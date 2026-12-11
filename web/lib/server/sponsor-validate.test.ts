import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";

import idl from "../vaultix/idl.json";
import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction } from "@solana/spl-token";

import { ASSOCIATED_TOKEN_PROGRAM_ID, associatedTokenAddress, TOKEN_PROGRAM_ID } from "../vaultix/pdas";
import { WITHDRAW_DAILY_LIMIT, WITHDRAW_USDC } from "../withdraw";
import type { AuthUser } from "./auth";
import { ApiError } from "./errors";
import { createSponsor, parseSecretKey, utcDay } from "./fee-payer";
import { createSigningRpcVerifier } from "./signing-rpc";
import { decodeTransaction, validateSponsoredTx, type SponsorContext } from "./sponsor-validate";

const programId = new PublicKey(idl.address);
const usdcMint = Keypair.generate().publicKey;
const feePayer = Keypair.generate();
const seller = Keypair.generate();
const stranger = Keypair.generate();
const blockhash = Keypair.generate().publicKey.toBase58();

const ctx: SponsorContext = {
  feePayer: feePayer.publicKey,
  userPubkeys: [seller.publicKey.toBase58()],
  programId,
  usdcMint,
  readOrder: async () => null,
};

/** A vaultix instruction with the IDL's accounts, overriding some by name. */
function vaultixIx(name: string, accounts: Record<string, PublicKey> = {}): TransactionInstruction {
  const def = idl.instructions.find((ix) => ix.name === name);
  if (!def) throw new Error(`no ${name} in IDL`);
  return new TransactionInstruction({
    programId,
    keys: def.accounts.map((a) => ({
      pubkey: accounts[a.name] ?? Keypair.generate().publicKey,
      isSigner: "signer" in a && a.signer === true,
      isWritable: "writable" in a && a.writable === true,
    })),
    data: Buffer.from(def.discriminator),
  });
}

function ataCreateIdempotent(owner: PublicKey, mint: PublicKey = usdcMint, payer = feePayer.publicKey) {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: associatedTokenAddress(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

function tx(instructions: TransactionInstruction[], signers: Keypair[] = [seller], payer = feePayer.publicKey) {
  const t = new Transaction({ feePayer: payer, recentBlockhash: blockhash }).add(...instructions);
  if (signers.length > 0) t.partialSign(...signers);
  return t;
}

function createOrderTx() {
  return tx([
    ataCreateIdempotent(seller.publicKey),
    vaultixIx("create_order", { seller: seller.publicKey, payer: feePayer.publicKey }),
  ]);
}

const settlementOrder = Keypair.generate().publicKey;
type Settlement = "refund_unshipped" | "release" | "confirm_receipt";

function settlementIx(name: Settlement, owner: PublicKey) {
  return vaultixIx(name, {
    order: settlementOrder,
    mint: usdcMint,
    token_program: TOKEN_PROGRAM_ID,
    ...(name === "refund_unshipped"
      ? { buyer_token: associatedTokenAddress(owner, usdcMint) }
      : { seller_token: associatedTokenAddress(owner, usdcMint), buyer: seller.publicKey }),
  });
}

const settlementAccount = { mint: usdcMint, seller: stranger.publicKey, buyer: seller.publicKey };

async function expectRejected(fn: () => unknown, pattern?: RegExp) {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("bad_request");
    if (pattern) expect((err as ApiError).message).toMatch(pattern);
    return;
  }
  throw new Error("expected the transaction to be rejected");
}

describe("validateSponsoredTx: valid transactions", () => {
  it("accepts the seller's ATA + create_order with the fee payer as rent payer", async () => {
    await expect(validateSponsoredTx(createOrderTx(), ctx)).resolves.toEqual(["create_order"]);
  });

  it("accepts pay with compute budget instructions within the caps", async () => {
    const t = tx([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_000 }),
      vaultixIx("pay", { buyer: seller.publicKey }),
    ]);
    await expect(validateSponsoredTx(t, ctx)).resolves.toEqual(["pay"]);
  });

  it("accepts permissionless release and close_order refunding the fee payer", async () => {
    await expect(validateSponsoredTx(tx([vaultixIx("release")], []), ctx)).resolves.toEqual(["release"]);
    const close = vaultixIx("close_order", { caller: seller.publicKey, rent_payer: feePayer.publicKey });
    await expect(validateSponsoredTx(tx([close]), ctx)).resolves.toEqual(["close_order"]);
  });

  it("round-trips through the wire format", async () => {
    const wire = createOrderTx().serialize({ requireAllSignatures: false }).toString("base64");
    await expect(validateSponsoredTx(decodeTransaction(wire), ctx)).resolves.toEqual(["create_order"]);
  });
});

describe("validateSponsoredTx: rule 1 (signers)", () => {
  it("rejects a signer that is not one of the user's accounts", async () => {
    const t = tx([vaultixIx("pay", { buyer: stranger.publicKey })], [stranger]);
    await expectRejected(() => validateSponsoredTx(t, ctx), /no es tuya/);
  });

  it("rejects a missing user signature", async () => {
    const t = tx([vaultixIx("pay", { buyer: seller.publicKey })], []);
    await expectRejected(() => validateSponsoredTx(t, ctx), /falta tu firma/);
  });

  it("rejects a signature that doesn't match the message", async () => {
    const t = tx([vaultixIx("pay", { buyer: seller.publicKey })]);
    const sig = t.signatures.find((s) => s.publicKey.equals(seller.publicKey))!;
    sig.signature = Buffer.alloc(64, 7);
    await expectRejected(() => validateSponsoredTx(t, ctx), /firma inválida/);
  });

  it("rejects a transaction whose fee payer is not ours, or already co-signed", async () => {
    const other = tx([vaultixIx("pay", { buyer: seller.publicKey })], [seller], seller.publicKey);
    await expectRejected(() => validateSponsoredTx(other, ctx), /comisión/);
    const preSigned = tx([vaultixIx("pay", { buyer: seller.publicKey })], [seller, feePayer]);
    await expectRejected(() => validateSponsoredTx(preSigned, ctx), /ya viene firmada/);
  });
});

describe("validateSponsoredTx: rule 2 (fee payer only pays rent)", () => {
  it("rejects a SOL transfer out of the fee payer", async () => {
    const drain = SystemProgram.transfer({
      fromPubkey: feePayer.publicKey,
      toPubkey: stranger.publicKey,
      lamports: 1_000_000_000,
    });
    await expectRejected(() => validateSponsoredTx(tx([drain, vaultixIx("release")], []), ctx));
  });

  it("rejects the fee payer in any vaultix slot other than payer / rent_payer", async () => {
    const asBuyer = tx([vaultixIx("pay", { buyer: feePayer.publicKey, buyer_token: Keypair.generate().publicKey })], []);
    await expectRejected(() => validateSponsoredTx(asBuyer, ctx), /cuenta que paga/);
    const asSellerToken = tx([vaultixIx("release", { seller_token: feePayer.publicKey })], []);
    await expectRejected(() => validateSponsoredTx(asSellerToken, ctx), /cuenta que paga/);
    const asCaller = tx([vaultixIx("close_order", { caller: feePayer.publicKey })], []);
    await expectRejected(() => validateSponsoredTx(asCaller, ctx), /cuenta que paga/);
  });

  it("rejects ATAs for another mint, another owner, or owned by the fee payer", async () => {
    const otherMint = tx([ataCreateIdempotent(seller.publicKey, Keypair.generate().publicKey), vaultixIx("release")], []);
    await expectRejected(() => validateSponsoredTx(otherMint, ctx), /otro token/);
    const otherOwner = tx([ataCreateIdempotent(stranger.publicKey), settlementIx("release", stranger.publicKey)], []);
    await expectRejected(() => validateSponsoredTx(otherOwner, ctx), /otra persona/);
  });
});

describe("validateSponsoredTx: settlement account recovery", () => {
  it.each(["release", "confirm_receipt", "refund_unshipped"] as const)(
    "accepts %s with the order recipient's canonical USDC account",
    async (name) => {
      const owner = name === "refund_unshipped" ? settlementAccount.buyer : settlementAccount.seller;
      const readOrder = vi.fn(async () => settlementAccount);
      const t = tx([ataCreateIdempotent(owner), settlementIx(name, owner)], name === "confirm_receipt" ? [seller] : []);
      await expect(validateSponsoredTx(t, { ...ctx, readOrder })).resolves.toEqual([name]);
      expect(readOrder).toHaveBeenCalledExactlyOnceWith(settlementOrder);
    },
  );

  it("rejects a canonical ATA owned by the caller if the order names somebody else", async () => {
    const t = tx([ataCreateIdempotent(seller.publicKey), settlementIx("release", seller.publicKey)], []);
    await expectRejected(() => validateSponsoredTx(t, { ...ctx, readOrder: async () => settlementAccount }), /otra persona/);
  });

  it("rejects a configured USDC mint that doesn't match the order's mint", async () => {
    const account = { ...settlementAccount, mint: Keypair.generate().publicKey };
    const owner = settlementAccount.seller;
    const t = tx([ataCreateIdempotent(owner), settlementIx("release", owner)], []);
    await expectRejected(() => validateSponsoredTx(t, { ...ctx, readOrder: async () => account }), /otro token/);
  });

  it("rejects a noncanonical ATA and a different token program before reading the order", async () => {
    const owner = settlementAccount.seller;
    const readOrder = vi.fn(async () => settlementAccount);
    const wrongAddress = ataCreateIdempotent(owner);
    wrongAddress.keys[1].pubkey = Keypair.generate().publicKey;
    await expectRejected(
      () => validateSponsoredTx(tx([wrongAddress, settlementIx("release", owner)], []), { ...ctx, readOrder }),
      /distinta del destino/,
    );
    const wrongProgram = settlementIx("release", owner);
    wrongProgram.keys.at(-1)!.pubkey = Keypair.generate().publicKey;
    await expectRejected(
      () => validateSponsoredTx(tx([ataCreateIdempotent(owner), wrongProgram], []), { ...ctx, readOrder }),
      /programa de tokens/,
    );
    expect(readOrder).not.toHaveBeenCalled();
  });

  it("rejects extra ATA creations, an ATA after settlement, and non-idempotent creation", async () => {
    const owner = settlementAccount.seller;
    const ata = ataCreateIdempotent(owner);
    const release = settlementIx("release", owner);
    const readOrder = vi.fn(async () => settlementAccount);
    const policy = { ...ctx, readOrder };
    await expectRejected(() => validateSponsoredTx(tx([ata, ataCreateIdempotent(seller.publicKey), release], []), policy), /solo se puede crear/);
    await expectRejected(() => validateSponsoredTx(tx([release, ata], []), policy), /antes de liquidar/);
    const nonIdempotent = ataCreateIdempotent(owner);
    nonIdempotent.data = Buffer.alloc(0);
    await expectRejected(() => validateSponsoredTx(tx([nonIdempotent, release], []), policy), /idempotente/);
    expect(readOrder).not.toHaveBeenCalled();
  });
});

describe("validateSponsoredTx: rule 3 (allowlist)", () => {
  it("rejects programs outside the allowlist", async () => {
    const memo = new TransactionInstruction({
      programId: new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
      keys: [],
      data: Buffer.from("hola"),
    });
    await expectRejected(() => validateSponsoredTx(tx([memo, vaultixIx("release")], []), ctx), /programa no permitido/);
  });

  it("rejects vaultix instructions that are not sponsored", async () => {
    for (const name of ["resolve_dispute", "initialize_config", "update_config"]) {
      const signerName = name === "resolve_dispute" ? "arbiter" : "admin";
      const t = tx([vaultixIx(name, { [signerName]: seller.publicKey })]);
      await expectRejected(() => validateSponsoredTx(t, ctx), /instrucción no permitida/);
    }
  });

  it("rejects a known discriminator with extra accounts", async () => {
    const ix = vaultixIx("release");
    ix.keys.push({ pubkey: Keypair.generate().publicKey, isSigner: false, isWritable: true });
    await expectRejected(() => validateSponsoredTx(tx([ix], []), ctx), /cuentas inesperadas/);
  });

  it("caps compute budget so priority fees can't drain the fee payer", async () => {
    const pricey = tx([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 100_001 }), vaultixIx("release")], []);
    await expectRejected(() => validateSponsoredTx(pricey, ctx), /prioridad/);
    const big = tx([ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), vaultixIx("release")], []);
    await expectRejected(() => validateSponsoredTx(big, ctx), /límite de cómputo/);
    const heap = tx([ComputeBudgetProgram.requestHeapFrame({ bytes: 256 * 1024 }), vaultixIx("release")], []);
    await expectRejected(() => validateSponsoredTx(heap, ctx), /no permitida/);
  });

  it("rejects transactions with no vaultix instruction", async () => {
    await expectRejected(() => validateSponsoredTx(tx([ataCreateIdempotent(seller.publicKey)], []), ctx), /ninguna operación/);
  });

  it("rejects garbage on the wire", async () => {
    await expectRejected(() => decodeTransaction("not base64 at all"));
    await expectRejected(() => decodeTransaction(""));
    await expectRejected(() => decodeTransaction(42));
  });
});

describe("createSponsor: rule 4 (daily limit) and sending", () => {
  const user: AuthUser = {
    privyUserId: "did:privy:ana",
    pubkey: seller.publicKey.toBase58(),
    solanaPubkeys: [seller.publicKey.toBase58()],
    email: null,
  };
  const wire = () => createOrderTx().serialize({ requireAllSignatures: false }).toString("base64");

  type SendFn = (raw: Buffer) => Promise<string>;

  function setup(
    count: number,
    send = vi.fn<SendFn>(async () => "sig123"),
    verifyRpc = async () => {},
    readOrder = ctx.readOrder,
  ) {
    const incrementUsage = vi.fn(async () => count);
    const sponsor = createSponsor({
      feePayer,
      programId,
      usdcMint,
      dailyLimit: 20,
      verifyRpc,
      readOrder,
      incrementUsage,
      send,
      now: () => new Date("2026-11-05T23:59:59Z"),
    });
    return { sponsor, incrementUsage, send };
  }

  it("co-signs and sends within the limit", async () => {
    const { sponsor, incrementUsage, send } = setup(20);
    await expect(sponsor(user, wire())).resolves.toEqual({ signature: "sig123" });
    expect(incrementUsage).toHaveBeenCalledWith("did:privy:ana", "2026-11-05");
    const sent = Transaction.from(send.mock.calls[0][0]);
    expect(sent.verifySignatures(true)).toBe(true);
  });

  it("looks up the order before co-signing a permissionless refund with an ATA", async () => {
    const readOrder = vi.fn(async () => settlementAccount);
    const { sponsor, send } = setup(1, undefined, undefined, readOrder);
    const owner = settlementAccount.buyer;
    const t = tx([ataCreateIdempotent(owner), settlementIx("refund_unshipped", owner)], []);
    await expect(sponsor(user, t.serialize({ requireAllSignatures: false }).toString("base64"))).resolves.toEqual({ signature: "sig123" });
    expect(readOrder).toHaveBeenCalledExactlyOnceWith(settlementOrder);
    expect(Transaction.from(send.mock.calls[0][0]).verifySignatures(true)).toBe(true);
  });

  it("does not co-sign, consume quota or send when the RPC cluster does not match", async () => {
    const verify = createSigningRpcVerifier({ getGenesisHash: async () => blockhash }, "devnet");
    const { sponsor, incrementUsage, send } = setup(1, undefined, verify);
    const transaction = wire();
    const partialSign = vi.spyOn(Transaction.prototype, "partialSign");
    try {
      await expect(sponsor(user, transaction)).rejects.toThrow("genesis hash does not match devnet");
      expect(partialSign).not.toHaveBeenCalled();
      expect(incrementUsage).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      partialSign.mockRestore();
    }
  });

  it("refuses once the limit is exceeded, without sending", async () => {
    const { sponsor, send } = setup(21);
    const err = await sponsor(user, wire()).catch((e: unknown) => e);
    expect((err as ApiError).code).toBe("rate_limited");
    expect(send).not.toHaveBeenCalled();
  });

  it("doesn't count invalid transactions", async () => {
    const { sponsor, incrementUsage } = setup(1);
    const bad = tx([vaultixIx("pay", { buyer: stranger.publicKey })], [stranger]);
    await expect(sponsor(user, bad.serialize({ requireAllSignatures: false }).toString("base64"))).rejects.toThrow(ApiError);
    expect(incrementUsage).not.toHaveBeenCalled();
  });

  it("maps an expired blockhash and other send failures", async () => {
    const expired = setup(1, vi.fn<SendFn>(async () => Promise.reject(new Error("Blockhash not found"))));
    expect(((await expired.sponsor(user, wire()).catch((e: unknown) => e)) as ApiError).code).toBe("blockhash_expired");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = setup(1, vi.fn<SendFn>(async () => Promise.reject(new Error("custom program error: 0x1770"))));
    expect(((await failed.sponsor(user, wire()).catch((e: unknown) => e)) as ApiError).code).toBe("tx_failed");
    warn.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Withdrawals (owner decision, option A)
// ---------------------------------------------------------------------------

const recipient = Keypair.generate().publicKey;

/** The USDC account of `owner` (classic token program). */
const usdcAta = (owner: PublicKey, mint: PublicKey = usdcMint) => associatedTokenAddress(owner, mint, TOKEN_PROGRAM_ID);

function destinationAtaCreate(owner: PublicKey = recipient, ata: PublicKey = usdcAta(recipient)) {
  return createAssociatedTokenAccountIdempotentInstruction(feePayer.publicKey, ata, owner, usdcMint, TOKEN_PROGRAM_ID);
}

function transferOut({
  amount = 2_000_000n,
  from = seller.publicKey,
  source = usdcAta(from),
  destination = usdcAta(recipient),
  mint = usdcMint,
  decimals = 6,
}: { amount?: bigint; from?: PublicKey; source?: PublicKey; destination?: PublicKey; mint?: PublicKey; decimals?: number } = {}) {
  return createTransferCheckedInstruction(source, mint, destination, from, amount, decimals, [], TOKEN_PROGRAM_ID);
}

describe("validateSponsoredTx: withdrawals", () => {
  it("accepts creating the destination's USDC account and a transfer out of your own", async () => {
    await expect(validateSponsoredTx(tx([destinationAtaCreate(), transferOut()]), ctx)).resolves.toEqual([WITHDRAW_USDC]);
  });

  it("accepts a transfer to an account that already exists", async () => {
    await expect(validateSponsoredTx(tx([transferOut()]), ctx)).resolves.toEqual([WITHDRAW_USDC]);
  });

  it("rejects less than the minimum (dust would drain the fee payer through account rent)", async () => {
    await expectRejected(() => validateSponsoredTx(tx([destinationAtaCreate(), transferOut({ amount: 999_999n })]), ctx), /mínimo/);
  });

  it("rejects money that doesn't come from the caller's own USDC account", async () => {
    await expectRejected(() => validateSponsoredTx(tx([transferOut({ source: usdcAta(stranger.publicKey) })]), ctx), /tu cuenta/);
  });

  it("rejects another token and wrong decimals", async () => {
    const otherMint = Keypair.generate().publicKey;
    await expectRejected(
      () => validateSponsoredTx(tx([transferOut({ mint: otherMint, source: usdcAta(seller.publicKey, otherMint) })]), ctx),
      /USDC/,
    );
    await expectRejected(() => validateSponsoredTx(tx([transferOut({ decimals: 9 })]), ctx), /decimales/);
  });

  it("rejects sending to the same account", async () => {
    await expectRejected(() => validateSponsoredTx(tx([transferOut({ destination: usdcAta(seller.publicKey) })]), ctx), /misma cuenta/);
  });

  it("rejects creating an account that isn't the destination", async () => {
    const other = Keypair.generate().publicKey;
    await expectRejected(
      () => validateSponsoredTx(tx([destinationAtaCreate(other, usdcAta(other)), transferOut()]), ctx),
      /destino/,
    );
  });

  it("rejects two transfers, or a withdrawal mixed with a Vaultix instruction", async () => {
    await expectRejected(() => validateSponsoredTx(tx([transferOut(), transferOut()]), ctx), /una transferencia/);
    await expectRejected(
      () => validateSponsoredTx(tx([transferOut(), vaultixIx("pay", { buyer: seller.publicKey })]), ctx),
      /no permitido/,
    );
  });

  it("rejects the fee payer as the source of the money", async () => {
    const t = tx([transferOut({ from: feePayer.publicKey })], [feePayer]);
    await expectRejected(() => validateSponsoredTx(t, ctx));
  });
});

describe("createSponsor: withdrawal daily cap", () => {
  const user: AuthUser = {
    privyUserId: "did:privy:ana",
    pubkey: seller.publicKey.toBase58(),
    solanaPubkeys: [seller.publicKey.toBase58()],
    email: null,
  };
  const wire = () => tx([destinationAtaCreate(), transferOut()]).serialize({ requireAllSignatures: false }).toString("base64");

  function setup(withdrawalsToday: number) {
    const incrementUsage = vi.fn(async (key: string) => (key.startsWith("withdraw:") ? withdrawalsToday : 1));
    const send = vi.fn(async () => "sig-withdraw");
    const sponsor = createSponsor({
      feePayer,
      programId,
      usdcMint,
      dailyLimit: 20,
      verifyRpc: async () => {},
      readOrder: ctx.readOrder,
      incrementUsage,
      send,
      now: () => new Date("2026-11-09T12:00:00Z"),
    });
    return { sponsor, incrementUsage, send };
  }

  it("counts a withdrawal in the general limit and in its own", async () => {
    const { sponsor, incrementUsage } = setup(1);
    await expect(sponsor(user, wire())).resolves.toEqual({ signature: "sig-withdraw" });
    expect(incrementUsage).toHaveBeenCalledWith("did:privy:ana", "2026-11-09");
    expect(incrementUsage).toHaveBeenCalledWith("withdraw:did:privy:ana", "2026-11-09");
  });

  it("stops at WITHDRAW_DAILY_LIMIT without sending", async () => {
    const { sponsor, send } = setup(WITHDRAW_DAILY_LIMIT + 1);
    const err = (await sponsor(user, wire()).catch((e: unknown) => e)) as ApiError;
    expect(err.code).toBe("rate_limited");
    expect(err.message).toMatch(/retiros por día/);
    expect(send).not.toHaveBeenCalled();
  });

  it("doesn't count a Vaultix operation as a withdrawal", async () => {
    const { sponsor, incrementUsage } = setup(99);
    await sponsor(user, createOrderTx().serialize({ requireAllSignatures: false }).toString("base64"));
    expect(incrementUsage).toHaveBeenCalledTimes(1);
  });
});

describe("fee payer helpers", () => {
  it("parses the secret key JSON and rejects anything else", () => {
    expect(parseSecretKey(JSON.stringify([...feePayer.secretKey])).publicKey.equals(feePayer.publicKey)).toBe(true);
    expect(() => parseSecretKey("[1,2,3]")).toThrow(/64 bytes/);
    expect(() => parseSecretKey("nope")).toThrow(/64 bytes/);
  });

  it("uses the UTC day", () => {
    expect(utcDay(new Date("2026-11-05T23:30:00-03:00"))).toBe("2026-11-06");
  });
});
