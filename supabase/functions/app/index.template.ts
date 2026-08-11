// AI리더 정규프로젝트 - static site + payment API, served from a single Supabase Edge Function.
//
// Security invariants enforced in this file:
// - The Toss secret key never leaves this server (never returned to the browser, never logged).
// - Only TEST keys (test_gck_ / test_gsk_ prefixes) are accepted; live/production keys are refused outright.
// - Order amount is decided server-side from PLAN definitions, never trusted from the client.
// - Payment confirmation re-validates the amount against the DB-stored order before calling Toss,
//   and again relies on Toss's own amount check, to prevent tampering.
// - Order status transitions are atomic (UPDATE ... WHERE status = 'pending') to prevent double-processing.

import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Values are substituted at build time from the workspace .env by scripts/prepare-function.mjs.
// Deno.env.get always takes precedence, so setting real Supabase project secrets later works too.
const TOSS_CLIENT_KEY = Deno.env.get("TOSS_CLIENT_KEY") ?? "__TOSS_CLIENT_KEY__";
const TOSS_SECRET_KEY = Deno.env.get("TOSS_SECRET_KEY") ?? "__TOSS_SECRET_KEY__";

const CLIENT_KEY_VALID = TOSS_CLIENT_KEY.startsWith("test_gck_");
const SECRET_KEY_VALID = TOSS_SECRET_KEY.startsWith("test_gsk_");
// Belt-and-suspenders: explicitly refuse anything that looks like a live key, even if prefix checks above are bypassed.
const LOOKS_LIVE = TOSS_CLIENT_KEY.startsWith("live_") || TOSS_SECRET_KEY.startsWith("live_");

const PAYMENTS_ENABLED = CLIENT_KEY_VALID && SECRET_KEY_VALID && !LOOKS_LIVE;

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

type PlanId = "lite" | "leader" | "insight";

const PLANS: Record<PlanId, { name: string; amount: number }> = {
  lite: { name: "라이트", amount: 500 },
  leader: { name: "리더", amount: 1500 },
  insight: { name: "인사이트", amount: 3000 },
};

// CORS: the frontend is hosted on a different origin (GitHub Pages), since Supabase
// forces a sandboxed response on any *.supabase.co page a browser navigates to directly.
// Plain fetch()/XHR calls (which is all the API ever receives) are unaffected by that,
// so cross-origin API access just needs these headers.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...(init.headers ?? {}),
    },
  });
}

function genOrderId(): string {
  return `ORD${Date.now()}${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`;
}

function genCustomerKey(): string {
  return `CUST_${crypto.randomUUID()}`;
}

// ---------- Static assets ----------
// Embedded directly (rather than read from disk) so serving never depends on the
// Edge Function's filesystem sandbox behavior at runtime.
// Contents are substituted at build time from dist/ by scripts/prepare-function.mjs.
const INDEX_HTML: string = __INDEX_HTML__;
const INDEX_CSS: string = __INDEX_CSS__;
const INDEX_JS: string = __INDEX_JS__;

const STATIC_ASSETS: Record<string, { body: string; contentType: string }> = {
  "/": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/index.html": { body: INDEX_HTML, contentType: "text/html; charset=utf-8" },
  "/assets/index.css": { body: INDEX_CSS, contentType: "text/css; charset=utf-8" },
  "/assets/index.js": { body: INDEX_JS, contentType: "text/javascript; charset=utf-8" },
};

function serveStatic(pathname: string): Response {
  const asset = STATIC_ASSETS[pathname];
  if (asset) {
    return new Response(asset.body, { headers: { "Content-Type": asset.contentType } });
  }
  // SPA fallback: unknown paths (e.g. "/" with query params) get index.html
  return new Response(INDEX_HTML, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

// ---------- API handlers ----------

function handleConfig(): Response {
  if (!PAYMENTS_ENABLED) {
    return json({ clientKey: null, disabled: true, message: "결제 기능이 비활성화되어 있습니다." }, { status: 200 });
  }
  return json({ clientKey: TOSS_CLIENT_KEY, disabled: false });
}

async function handleCreateOrder(req: Request): Promise<Response> {
  if (!PAYMENTS_ENABLED) {
    return json({ message: "결제 기능이 비활성화되어 있습니다." }, { status: 503 });
  }

  let body: { planId?: string };
  try {
    body = await req.json();
  } catch {
    return json({ message: "잘못된 요청입니다." }, { status: 400 });
  }

  const planId = body.planId as PlanId;
  const plan = PLANS[planId];
  if (!plan) {
    return json({ message: "존재하지 않는 요금제입니다." }, { status: 400 });
  }

  const orderId = genOrderId();
  const customerKey = genCustomerKey();

  const { error } = await supabase.from("orders").insert({
    order_id: orderId,
    plan_id: planId,
    plan_name: plan.name,
    amount: plan.amount,
    customer_key: customerKey,
    status: "pending",
  });

  if (error) {
    console.error("order insert failed", error.message);
    return json({ message: "주문 생성에 실패했습니다. 잠시 후 다시 시도해주세요." }, { status: 500 });
  }

  return json({
    orderId,
    customerKey,
    amount: plan.amount,
    planName: plan.name,
  });
}

async function handleConfirmPayment(req: Request): Promise<Response> {
  if (!SECRET_KEY_VALID || LOOKS_LIVE) {
    return json({ message: "결제 승인 기능이 비활성화되어 있습니다." }, { status: 503 });
  }

  let body: { paymentKey?: string; orderId?: string; amount?: number };
  try {
    body = await req.json();
  } catch {
    return json({ message: "잘못된 요청입니다." }, { status: 400 });
  }

  const { paymentKey, orderId, amount } = body;
  if (!paymentKey || !orderId || typeof amount !== "number") {
    return json({ message: "결제 정보가 올바르지 않습니다." }, { status: 400 });
  }

  const { data: order, error: fetchError } = await supabase
    .from("orders")
    .select("*")
    .eq("order_id", orderId)
    .maybeSingle();

  if (fetchError || !order) {
    return json({ message: "주문 내역을 찾을 수 없습니다." }, { status: 404 });
  }

  // Idempotent: already confirmed previously (e.g. duplicate confirm call, browser back/forward)
  if (order.status === "paid") {
    return json({
      status: "DONE",
      planName: order.plan_name,
      amount: order.amount,
      orderId: order.order_id,
      alreadyProcessed: true,
    });
  }

  if (order.status !== "pending") {
    return json({ message: "이미 처리된 주문입니다." }, { status: 409 });
  }

  // Anti-tampering: compare the amount recorded at order-creation time against what the client (and Toss) report
  if (order.amount !== amount) {
    await supabase.from("orders").update({ status: "failed" }).eq("order_id", orderId).eq("status", "pending");
    return json({ message: "결제 금액이 일치하지 않습니다." }, { status: 400 });
  }

  // Call Toss Payments confirm API
  let tossResult: any;
  try {
    const authHeader = "Basic " + btoa(`${TOSS_SECRET_KEY}:`);
    const tossRes = await fetch("https://api.tosspayments.com/v1/payments/confirm", {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ paymentKey, orderId, amount }),
    });
    tossResult = await tossRes.json();

    if (!tossRes.ok || tossResult.status !== "DONE") {
      await supabase.from("orders").update({ status: "failed" }).eq("order_id", orderId).eq("status", "pending");
      return json(
        { message: tossResult?.message || "결제 승인에 실패했습니다." },
        { status: 400 }
      );
    }
  } catch (err) {
    console.error("toss confirm request failed", err instanceof Error ? err.message : err);
    return json({ message: "결제 승인 중 네트워크 오류가 발생했습니다. 잠시 후 다시 시도해주세요." }, { status: 502 });
  }

  // Atomic transition: only succeeds if still 'pending' -- prevents double counting on concurrent confirms
  const { data: updated, error: updateError } = await supabase
    .from("orders")
    .update({
      status: "paid",
      payment_key: paymentKey,
      approved_at: new Date().toISOString(),
    })
    .eq("order_id", orderId)
    .eq("status", "pending")
    .select()
    .maybeSingle();

  if (updateError) {
    console.error("order update failed", updateError.message);
    return json({ message: "결제 승인 기록 중 오류가 발생했습니다." }, { status: 500 });
  }

  if (!updated) {
    // Someone else won the race and already marked it paid; treat as success (idempotent).
    return json({
      status: "DONE",
      planName: order.plan_name,
      amount: order.amount,
      orderId: order.order_id,
      alreadyProcessed: true,
    });
  }

  return json({
    status: "DONE",
    planName: updated.plan_name,
    amount: updated.amount,
    orderId: updated.order_id,
  });
}

async function handleStats(): Promise<Response> {
  const { data: paidOrders, error } = await supabase
    .from("orders")
    .select("plan_id, plan_name, amount, order_id, approved_at")
    .eq("status", "paid")
    .order("approved_at", { ascending: false });

  if (error) {
    console.error("stats query failed", error.message);
    return json({ message: "구독 현황을 불러오지 못했습니다." }, { status: 500 });
  }

  const rows = paidOrders ?? [];
  const activeSubscriptions = rows.length;
  const successfulPayments = rows.length;
  const totalAmount = rows.reduce((sum, r) => sum + r.amount, 0);

  const planCounts: Record<PlanId, number> = { lite: 0, leader: 0, insight: 0 };
  for (const row of rows) {
    const pid = row.plan_id as PlanId;
    if (pid in planCounts) planCounts[pid] += 1;
  }

  const recentPayments = rows.slice(0, 10).map((r) => ({
    orderId: maskOrderId(r.order_id),
    planName: r.plan_name,
    amount: r.amount,
    approvedAt: r.approved_at,
  }));

  return json({
    activeSubscriptions,
    successfulPayments,
    totalAmount,
    planCounts,
    recentPayments,
  });
}

function maskOrderId(orderId: string): string {
  if (orderId.length <= 8) return orderId;
  return `${orderId.slice(0, 6)}****${orderId.slice(-4)}`;
}

// ---------- Router ----------
Deno.serve(async (req: Request) => {
  const url = new URL(req.url);
  // Supabase does not strip the function slug from the incoming path, so
  // "/functions/v1/app/api/config" (or just "/app/api/config") arrives as-is.
  let pathname = url.pathname.replace(/^\/functions\/v1/, "");
  if (pathname.startsWith("/app")) pathname = pathname.slice(4) || "/";

  try {
    if (req.method === "OPTIONS" && pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (pathname === "/api/config" && req.method === "GET") {
      return handleConfig();
    }
    if (pathname === "/api/orders" && req.method === "POST") {
      return await handleCreateOrder(req);
    }
    if (pathname === "/api/payments/confirm" && req.method === "POST") {
      return await handleConfirmPayment(req);
    }
    if (pathname === "/api/stats" && req.method === "GET") {
      return await handleStats();
    }
    if (pathname.startsWith("/api/")) {
      return json({ message: "Not found" }, { status: 404 });
    }

    return serveStatic(pathname);
  } catch (err) {
    console.error("unhandled error", err instanceof Error ? err.message : err);
    return json({ message: "서버 오류가 발생했습니다." }, { status: 500 });
  }
});
