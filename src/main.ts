import "./style.css";

// The frontend is hosted separately (GitHub Pages) from the API (Supabase Edge Function),
// since Supabase forces text/plain + a sandboxed CSP on any *.supabase.co response when a
// browser navigates to it directly -- but ordinary fetch()/XHR calls are unaffected, so the
// API works fine cross-origin as long as it sends CORS headers (see index.template.ts).
const API_BASE = "https://ibvcyzonlrwzuqcdgpwc.supabase.co/functions/v1/app";

declare global {
  interface Window {
    TossPayments: (clientKey: string) => TossPaymentsInstance;
  }
}

interface TossPaymentsInstance {
  widgets: (options: { customerKey: string }) => TossWidgets;
}

interface TossWidgets {
  setAmount: (amount: { currency: string; value: number }) => Promise<void>;
  renderPaymentMethods: (options: { selector: string; variantKey?: string }) => Promise<unknown>;
  renderAgreement: (options: { selector: string; variantKey?: string }) => Promise<unknown>;
  requestPayment: (options: {
    orderId: string;
    orderName: string;
    successUrl: string;
    failUrl: string;
    customerEmail?: string;
    customerName?: string;
  }) => Promise<void>;
}

interface Plan {
  id: "lite" | "leader" | "insight";
  name: string;
  price: number;
  tagline: string;
  featured?: boolean;
  features: string[];
}

const PLANS: Plan[] = [
  {
    id: "lite",
    name: "라이트",
    price: 500,
    tagline: "AI 트렌드, 가볍게 시작해보고 싶다면",
    features: [
      "평일 오전 8시 카카오톡 발송",
      "국내 핵심 AI 뉴스 5선",
      "뉴스별 3줄 요약",
      "중요 키워드 정리",
    ],
  },
  {
    id: "leader",
    name: "리더",
    price: 1500,
    tagline: "가장 많이 선택하는 균형 잡힌 구성",
    featured: true,
    features: [
      "라이트의 모든 콘텐츠",
      "국내외 AI 트렌드 12선",
      "산업·제품·활용 사례 큐레이션",
      "업무 적용 포인트",
      "주간 트렌드 리캡",
    ],
  },
  {
    id: "insight",
    name: "인사이트",
    price: 3000,
    tagline: "깊이 있는 분석과 리포트가 필요하다면",
    features: [
      "리더의 모든 콘텐츠",
      "국내외 심층 AI 트렌드 25선",
      "정책·투자·논문·오픈소스 분석",
      "분야별 비즈니스 영향 해설",
      "주요 이슈 속보",
      "월간 인사이트 리포트",
    ],
  },
];

const won = (n: number) => `${n.toLocaleString("ko-KR")}원`;

const pricingGrid = document.getElementById("pricing-grid")!;
pricingGrid.innerHTML = PLANS.map(
  (plan) => `
  <div class="plan-card ${plan.featured ? "featured" : ""}">
    ${plan.featured ? '<span class="plan-ribbon">가장 추천하는 요금제</span>' : ""}
    <span class="plan-name">${plan.name}</span>
    <p class="plan-price">${won(plan.price)}<span> / 월</span></p>
    <p class="plan-desc">${plan.tagline}</p>
    <ul class="plan-features">
      ${plan.features.map((f) => `<li>${f}</li>`).join("")}
    </ul>
    <button class="btn ${plan.featured ? "btn-primary" : "btn-ghost"} plan-select-btn" data-plan="${plan.id}" type="button">
      ${plan.name} 구독하기
    </button>
  </div>
`
).join("");

// ---------- Toast ----------
const toastEl = document.getElementById("result-toast") as HTMLDivElement;
let toastTimer: number | undefined;
function showToast(message: string, kind: "success" | "error" | "info" = "info") {
  toastEl.textContent = message;
  toastEl.className = `toast ${kind === "info" ? "" : kind}`;
  toastEl.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastEl.hidden = true;
  }, 5000);
}

// ---------- Config ----------
let clientKey: string | null = null;
let paymentsDisabled = false;

async function loadConfig() {
  try {
    const res = await fetch(`${API_BASE}/api/config`);
    const data = await res.json();
    if (!res.ok || !data.clientKey) {
      paymentsDisabled = true;
      return;
    }
    clientKey = data.clientKey;
  } catch {
    paymentsDisabled = true;
  }
}

// ---------- Payment modal ----------
const modal = document.getElementById("payment-modal") as HTMLDivElement;
const modalTitle = document.getElementById("modal-title")!;
const modalPlanDesc = document.getElementById("modal-plan-desc")!;
const modalError = document.getElementById("modal-error") as HTMLParagraphElement;
const payBtn = document.getElementById("pay-btn") as HTMLButtonElement;
const closeBtn = document.getElementById("modal-close")!;

let currentWidgets: TossWidgets | null = null;
let currentOrder: { orderId: string; amount: number; planName: string } | null = null;

function closeModal() {
  modal.hidden = true;
  document.getElementById("payment-method")!.innerHTML = "";
  document.getElementById("agreement")!.innerHTML = "";
  currentWidgets = null;
  currentOrder = null;
  modalError.hidden = true;
}

closeBtn.addEventListener("click", closeModal);
modal.addEventListener("click", (e) => {
  if (e.target === modal) closeModal();
});

function setModalError(message: string | null) {
  if (!message) {
    modalError.hidden = true;
    modalError.textContent = "";
    return;
  }
  modalError.hidden = false;
  modalError.textContent = message;
}

async function openPaymentModal(planId: Plan["id"]) {
  const plan = PLANS.find((p) => p.id === planId);
  if (!plan) return;

  if (paymentsDisabled || !clientKey) {
    showToast("결제 기능을 사용할 수 없습니다. 잠시 후 다시 시도해주세요.", "error");
    return;
  }

  modalTitle.textContent = `${plan.name} 구독 신청`;
  modalPlanDesc.textContent = `월 ${won(plan.price)} · ${plan.tagline}`;
  modal.hidden = false;
  payBtn.disabled = true;
  payBtn.textContent = "결제창을 준비하는 중...";
  setModalError(null);

  try {
    const orderRes = await fetch(`${API_BASE}/api/orders`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId }),
    });
    const orderData = await orderRes.json();
    if (!orderRes.ok) {
      throw new Error(orderData.message || "주문 생성에 실패했습니다.");
    }

    currentOrder = {
      orderId: orderData.orderId,
      amount: orderData.amount,
      planName: orderData.planName,
    };

    const tossPayments = window.TossPayments(clientKey);
    const widgets = tossPayments.widgets({ customerKey: orderData.customerKey });
    currentWidgets = widgets;

    await widgets.setAmount({ currency: "KRW", value: orderData.amount });
    await Promise.all([
      widgets.renderPaymentMethods({ selector: "#payment-method", variantKey: "DEFAULT" }),
      widgets.renderAgreement({ selector: "#agreement", variantKey: "AGREEMENT" }),
    ]);

    payBtn.disabled = false;
    payBtn.textContent = "테스트 결제 진행하기";
  } catch (err) {
    console.error(err);
    setModalError(
      err instanceof Error ? err.message : "결제창을 불러오지 못했습니다. 네트워크 상태를 확인해주세요."
    );
    payBtn.disabled = true;
    payBtn.textContent = "테스트 결제 진행하기";
  }
}

payBtn.addEventListener("click", async () => {
  if (!currentWidgets || !currentOrder) return;
  setModalError(null);
  payBtn.disabled = true;
  payBtn.textContent = "결제 진행 중...";

  try {
    const origin = window.location.origin;
    await currentWidgets.requestPayment({
      orderId: currentOrder.orderId,
      orderName: `AI리더 ${currentOrder.planName} 구독`,
      successUrl: `${origin}/?payment=success`,
      failUrl: `${origin}/?payment=fail`,
    });
  } catch (err: any) {
    if (err?.code === "USER_CANCEL") {
      setModalError(null);
    } else {
      setModalError(err?.message || "결제 요청 중 오류가 발생했습니다. 네트워크 상태를 확인해주세요.");
    }
    payBtn.disabled = false;
    payBtn.textContent = "테스트 결제 진행하기";
  }
});

document.querySelectorAll<HTMLButtonElement>("[data-plan]").forEach((btn) => {
  btn.addEventListener("click", () => openPaymentModal(btn.dataset.plan as Plan["id"]));
});

// ---------- Stats dashboard ----------
const PLAN_LABELS: Record<string, string> = { lite: "라이트 (500원)", leader: "리더 (1,500원)", insight: "인사이트 (3,000원)" };

async function loadStats() {
  const refreshBtn = document.getElementById("refresh-btn") as HTMLButtonElement;
  refreshBtn.disabled = true;
  refreshBtn.textContent = "불러오는 중...";
  try {
    const res = await fetch(`${API_BASE}/api/stats`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || "통계를 불러오지 못했습니다.");

    document.getElementById("stat-active")!.textContent = `${data.activeSubscriptions}건`;
    document.getElementById("stat-success")!.textContent = `${data.successfulPayments}건`;
    document.getElementById("stat-amount")!.textContent = won(data.totalAmount);

    const planStatsGrid = document.getElementById("stats-plans")!;
    planStatsGrid.innerHTML = Object.entries(PLAN_LABELS)
      .map(([planId, label]) => {
        const count = data.planCounts?.[planId] ?? 0;
        return `
          <div class="plan-stat-card">
            <span class="plan-stat-name">${label}</span>
            <span class="plan-stat-count">${count}건</span>
          </div>
        `;
      })
      .join("");

    const recentList = document.getElementById("recent-list")!;
    const recent: any[] = data.recentPayments || [];
    if (recent.length === 0) {
      recentList.innerHTML = `<p class="empty-state">아직 결제 내역이 없습니다.</p>`;
    } else {
      recentList.innerHTML = recent
        .map((item) => {
          const time = new Date(item.approvedAt).toLocaleString("ko-KR", {
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
          });
          return `
            <div class="recent-item">
              <span class="recent-plan">${item.planName}</span>
              <span class="recent-order">${item.orderId}</span>
              <span class="recent-amount">${won(item.amount)}</span>
              <span class="recent-time">${time}</span>
            </div>
          `;
        })
        .join("");
    }
  } catch (err) {
    console.error(err);
    showToast("구독 현황을 불러오는 중 오류가 발생했습니다.", "error");
  } finally {
    refreshBtn.disabled = false;
    refreshBtn.textContent = "새로고침";
  }
}

document.getElementById("refresh-btn")!.addEventListener("click", loadStats);

// ---------- Handle success/fail redirect ----------
async function handlePaymentRedirect() {
  const params = new URLSearchParams(window.location.search);
  const flow = params.get("payment");
  if (!flow) return;

  if (flow === "success") {
    const paymentKey = params.get("paymentKey");
    const orderId = params.get("orderId");
    const amount = params.get("amount");

    if (paymentKey && orderId && amount) {
      try {
        const res = await fetch(`${API_BASE}/api/payments/confirm`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paymentKey, orderId, amount: Number(amount) }),
        });
        const data = await res.json();
        if (res.ok && data.status === "DONE") {
          showToast(`${data.planName} 구독 테스트 결제가 완료되었습니다. (실제 출금 아님)`, "success");
          loadStats();
        } else {
          showToast(data.message || "결제 승인에 실패했습니다.", "error");
        }
      } catch {
        showToast("결제 승인 중 네트워크 오류가 발생했습니다.", "error");
      }
    } else {
      showToast("결제 정보가 올바르지 않습니다.", "error");
    }
  } else if (flow === "fail") {
    const message = params.get("message");
    showToast(message ? `결제가 취소되었습니다: ${message}` : "결제가 취소되었습니다.", "error");
  }

  // Strip query params from the address bar
  window.history.replaceState({}, document.title, window.location.pathname);
}

// ---------- Init ----------
(async function init() {
  await loadConfig();
  await handlePaymentRedirect();
  loadStats();
})();
