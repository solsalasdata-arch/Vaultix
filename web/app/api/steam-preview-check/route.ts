// Temporary B0 probe. This branch only exists to produce a Vercel preview.
export const runtime = "nodejs";
export const maxDuration = 60;

const inventory = "https://steamcommunity.com/inventory/76561198074762801/730/2?l=english&count=2000";

function readDescriptionFields(value: unknown) {
  const fields = new Set<string>();
  const labels = new Set<string>();
  if (!Array.isArray(value)) return { descriptionCount: 0, fieldHits: [], labelHits: [] };

  for (const description of value) {
    if (!description || typeof description !== "object") continue;
    for (const key of Object.keys(description)) {
      if (/^(?:float(?:_?value)?|paint_?(?:seed|wear)|pattern(?:_?(?:index|template))?)$/i.test(key)) {
        fields.add(key);
      }
    }
    const nested = (description as { descriptions?: unknown }).descriptions;
    if (!Array.isArray(nested)) continue;
    for (const line of nested) {
      const label = typeof line?.value === "string"
        ? line.value.match(/(?:float value|paint seed|pattern template)/i)?.[0]
        : undefined;
      if (label) labels.add(label.toLowerCase());
    }
  }

  return { descriptionCount: value.length, fieldHits: [...fields].sort(), labelHits: [...labels].sort() };
}

export async function GET() {
  if (
    process.env.VERCEL_ENV !== "preview" ||
    (process.env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "devnet") !== "devnet"
  ) return new Response(null, { status: 404 });

  const samples = [];
  for (let request = 1; request <= 5; request++) {
    const start = performance.now();
    let status: number | null = null;
    try {
      const response = await fetch(inventory, {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(7_000),
      });
      status = response.status;
      const text = await response.text();
      const latencyMs = Math.round(performance.now() - start);
      if (!response.ok) {
        samples.push({ request, status, latencyMs, retryAfter: response.headers.get("retry-after") });
        continue;
      }
      const payload = JSON.parse(text);
      samples.push({
        request,
        status,
        latencyMs,
        inventorySuccess: payload?.success === 1 || payload?.success === true,
        ...readDescriptionFields(payload?.descriptions),
      });
    } catch (error) {
      samples.push({ request, status, latencyMs: Math.round(performance.now() - start),
        error: error instanceof Error ? error.name : "UnknownError" });
    }
  }
  return Response.json({
    region: process.env.VERCEL_REGION ?? null,
    saw429: samples.some((sample) => sample.status === 429),
    samples,
  }, { headers: { "Cache-Control": "no-store" } });
}
