// Page: WARP 中继 — Docker WARP relay pool, observed egress and free quota.
import {
  ensureWarpRelayPool,
  fetchWarpRelays,
  hasSession,
  scaleWarpRelayPool,
  warpRelayAction,
} from "../api.js";
import { t, onChange } from "../i18n.js";
import { $, confirmDialog, el, emptyRow, formatNumber, toast } from "../ui.js";

const PAGE_ID = "warp-relays";
const POLL_MS = 5000;
const MIN_COUNT = 1;
const MAX_COUNT = 64;
const NEAR_LIMIT = 0.9;

let data = null;
let timer = null;
let loading = false;
let acting = false;
let generation = 0;
let loadError = "";

const states = {
  running: ["运行中", "warp.state.running"],
  exited: ["已退出", "warp.state.exited"],
  missing: ["缺失", "warp.state.missing"],
};

function stateLabel(state) {
  const entry = states[state];
  return entry ? t(entry[0], entry[1]) : state || "—";
}

function stateTone(state) {
  if (state === "running") return "ok";
  if (state === "missing") return "bad";
  return "warn";
}

function th(text, key, className) {
  return el("th", {
    ...(className ? { class: className } : {}),
    text,
    "data-i18n": key,
  });
}

function build() {
  const id = `page-${PAGE_ID}`;
  if (document.getElementById(id)) return;
  const body = el("tbody", { id: "warp-rows" });
  const table = el(
    "table",
    {
      class: "table warp-table",
      "aria-label": t("WARP 中继池", "warp.title"),
      "data-i18n-attr": "aria-label:warp.title",
    },
    [
      el("thead", {}, [
        el("tr", {}, [
          th("#", "warp.col.index", "num"),
          th(t("状态", "warp.col.state"), "warp.col.state"),
          th(t("观测出口", "warp.col.egress"), "warp.col.egress"),
          th(t("隧道地址", "warp.col.tunnel"), "warp.col.tunnel"),
          th(t("额度", "warp.col.quota"), "warp.col.quota"),
          th(t("剩余", "warp.col.remaining"), "warp.col.remaining", "num"),
          th(t("标记", "warp.col.marks"), "warp.col.marks"),
          th(t("操作", "warp.col.actions"), "warp.col.actions"),
        ]),
      ]),
      body,
    ],
  );
  const section = el("section", { id, class: "page hidden" }, [
    el("section", { class: "section" }, [
      el("div", { class: "section-head" }, [
        el("div", {}, [
          el("h2", {
            class: "section-title",
            text: t("WARP 中继池", "warp.title"),
            "data-i18n": "warp.title",
          }),
          el("p", {
            class: "section-caption",
            text: t("每个中继是独立注册的 WARP 容器；观测出口决定其免费模型额度。", "warp.caption"),
            "data-i18n": "warp.caption",
          }),
        ]),
        el("div", { class: "key-actions" }, [
          el("button", {
            id: "warp-ensure",
            type: "button",
            class: "btn btn-sm",
            text: t("补齐池", "warp.ensure"),
            "data-i18n": "warp.ensure",
          }),
          el("button", {
            id: "warp-rotate-all",
            type: "button",
            class: "btn btn-sm btn-danger",
            text: t("全部换新出口", "warp.rotateAll"),
            "data-i18n": "warp.rotateAll",
          }),
        ]),
      ]),
      el("div", { id: "warp-meta", class: "chips" }),
      el("p", { id: "warp-hint", class: "section-caption", hidden: true }),
      el("p", { id: "warp-error", class: "section-caption bad", role: "status" }),
      el("div", { class: "field" }, [
        el("label", {
          for: "warp-scale",
          text: t("池大小（1–64）", "warp.scale"),
          "data-i18n": "warp.scale",
        }),
        el("input", { id: "warp-scale", type: "number", min: MIN_COUNT, max: MAX_COUNT, step: 1 }),
      ]),
      el("div", { class: "actions" }, [
        el("button", {
          id: "warp-scale-apply",
          type: "button",
          class: "btn btn-sm",
          text: t("应用池大小", "warp.scaleApply"),
          "data-i18n": "warp.scaleApply",
        }),
      ]),
    ]),
    el("section", { class: "section" }, [
      el("div", { class: "table-wrap" }, [table]),
    ]),
  ]);
  $("#main").append(section);
  const group = $('.nav-group-title[data-i18n="nav.group.models"]')?.parentElement;
  if (!document.querySelector(`.nav-item[data-page="${PAGE_ID}"]`)) {
    group?.append(
      el("button", {
        class: "nav-item",
        dataset: { page: PAGE_ID },
        text: t("WARP 中继", "nav.warp-relays"),
        "data-i18n": "nav.warp-relays",
      }),
    );
  }
}

function renderMeta() {
  const host = $("#warp-meta");
  const hint = $("#warp-hint");
  host.replaceChildren();
  if (hint) {
    hint.hidden = !data || data.enabled;
    if (data && !data.enabled)
      hint.textContent = t(
        "服务端已关闭 WARP 中继；请先在后台配置中启用，再管理容器。",
        "warp.disabledHint",
      );
  }
  if (!data) {
    host.append(
      el("span", {
        class: "section-caption",
        text: loadError ? t("暂不可用", "warp.unavailable") : t("读取中…", "warp.loading"),
      }),
    );
    return;
  }
  host.append(
    el("span", { class: "chip" }, [
      el("span", {
        class: `status ${data.enabled ? "ok" : "warn"}`,
        text: data.enabled ? t("已启用", "warp.enabled") : t("未启用", "warp.disabled"),
      }),
    ]),
    el("span", { class: "chip", text: `${t("镜像", "warp.image")} ${data.image || "—"}` }),
    el("span", { class: "chip", text: `${t("池", "warp.count")} ${formatNumber(data.count)}` }),
  );
}

function renderRelay(relay) {
  const used = Number(relay.used) || 0;
  const learned = relay.limit_source === "learned" && Number(relay.limit) > 0;
  const limit = learned ? Number(relay.limit) : 0;
  const exhausted = !!relay.exhausted || (learned && used >= limit);
  const nearLimit = learned && used / limit >= NEAR_LIMIT;
  const unknownHint = t(
    "每日免费额度尚未得知，需一次真实的每日拒绝后才能确认。",
    "warp.quota.unknown",
  );
  const quota = el(
    "td",
    { class: exhausted ? "quota-danger" : nearLimit ? "quota-low" : "" },
    learned
      ? [
          el("div", { text: `${formatNumber(used)} / ${formatNumber(limit)}` }),
          el("progress", {
            max: limit,
            value: Math.min(used, limit),
            "aria-label": t(`额度 ${used} / ${limit}`, "warp.quota.aria", used, limit),
          }),
        ]
      : [
          el("div", { role: "note", title: unknownHint, "aria-label": unknownHint }, [
            el("span", { text: `${formatNumber(used)} / —` }),
            exhausted
              ? el("span", { text: ` ${t("已用尽", "warp.quota.exhausted")}` })
              : null,
          ].filter(Boolean)),
        ],
  );
  const marks = el("div", { class: "key-actions" });
  if (relay.suspect)
    marks.append(el("span", { class: "status warn", text: t("可疑", "warp.suspect") }));
  if (relay.strikes > 0)
    marks.append(
      el("span", {
        class: "warn",
        text: t(`连续异常 ${relay.strikes}`, "warp.strikes", relay.strikes),
      }),
    );
  if (relay.error)
    marks.append(
      el("div", {
        class: "section-caption bad proxy-address",
        title: relay.error,
        text: relay.error,
      }),
    );
  if (!marks.children.length) marks.append(el("span", { text: "—" }));
  const actions = el("div", { class: "key-actions" });
  for (const [action, label, danger] of [
    ["start", t("启动", "warp.start"), false],
    ["stop", t("停止", "warp.stop"), false],
    ["restart", t("重启", "warp.restart"), false],
    ["rekey", t("重新注册", "warp.rekey"), true],
    ["remove", t("移除", "common.remove"), true],
  ]) {
    actions.append(
      el("button", {
        type: "button",
        class: `btn btn-sm ${danger ? "btn-danger" : "btn-ghost"}`,
        text: label,
        "data-action": action,
        "data-state": relay.state || "",
        onclick: () => runAction(relay, action),
      }),
    );
  }
  return el("tr", {}, [
    el("td", { class: "num", text: String(relay.index) }),
    el("td", {}, [
      el("span", { class: `status ${stateTone(relay.state)}`, text: stateLabel(relay.state) }),
    ]),
    el("td", {}, [
      el("div", {
        class: "mono warp-address",
        title: relay.egress || "",
        text: relay.egress || "—",
      }),
    ]),
    el("td", {}, [
      el("div", {
        class: "section-caption mono warp-address",
        title: relay.tunnel || "",
        text: relay.tunnel || "—",
      }),
    ]),
    quota,
    el("td", {
      class: "num",
      text: Number(relay.limit) > 0 && relay.remaining != null ? formatNumber(relay.remaining) : "—",
    }),
    el("td", {}, [marks]),
    el("td", {}, [actions]),
  ]);
}

function render() {
  renderMeta();
  if (!data) return;
  const host = $("#warp-rows");
  const active = document.activeElement;
  const focusedRow = active && host.contains(active) ? active.closest("tr") : null;
  const restore =
    focusedRow && active.matches("button[data-action]")
      ? { index: [...host.children].indexOf(focusedRow), action: active.dataset.action }
      : null;
  host.replaceChildren();
  const relays = data.relays || [];
  for (const relay of relays) host.append(renderRelay(relay));
  if (!relays.length) emptyRow(host, 8, t("中继池为空。使用“补齐池”创建中继。", "warp.empty"));
  if (restore)
    host.children[restore.index]
      ?.querySelector(`button[data-action="${restore.action}"]`)
      ?.focus({ preventScroll: true });
  const input = $("#warp-scale");
  if (input && document.activeElement !== input) input.value = data.count;
  refreshControls();
}

function refreshControls() {
  const busy = acting || (data !== null && data.enabled === false);
  const ensure = $("#warp-ensure");
  if (ensure) ensure.disabled = busy || loading;
  const rotate = $("#warp-rotate-all");
  if (rotate) rotate.disabled = busy || loading;
  const apply = $("#warp-scale-apply");
  if (apply) apply.disabled = busy || loading;
  const input = $("#warp-scale");
  if (input) input.disabled = busy;
  for (const button of document.querySelectorAll("#warp-rows button[data-action]")) {
    const action = button.dataset.action;
    const state = button.dataset.state;
    button.disabled =
      busy ||
      (action === "start" && state === "running") ||
      (action === "stop" && state !== "running");
  }
}

function stopTimer() {
  clearInterval(timer);
  timer = null;
}

function interacting() {
  const host = $("#warp-rows");
  return !!host && (host.contains(document.activeElement) || host.matches(":hover"));
}

function startTimer() {
  stopTimer();
  timer = setInterval(() => {
    if (!document.hidden && !interacting()) load();
  }, POLL_MS);
}

async function load() {
  if (loading || acting || !hasSession()) return;
  const operation = generation;
  loading = true;
  refreshControls();
  try {
    const value = await fetchWarpRelays();
    if (operation !== generation || !hasSession()) return;
    data = value;
    loadError = "";
    $("#warp-error").textContent = "";
    render();
  } catch (error) {
    if (operation !== generation || !hasSession()) return;
    loadError = error.message;
    $("#warp-error").textContent = t(
      `查询失败：${error.message}`,
      "warp.loadFailed",
      error.message,
    );
    if (!data) renderMeta();
  } finally {
    if (operation === generation) {
      loading = false;
      refreshControls();
    }
  }
}

async function ensurePool() {
  if (acting || loading || !hasSession()) return;
  const operation = generation;
  acting = true;
  refreshControls();
  try {
    const value = await ensureWarpRelayPool();
    if (operation !== generation || !hasSession()) return;
    data = value;
    loadError = "";
    $("#warp-error").textContent = "";
    render();
    toast(t("池已补齐", "warp.ensured"));
  } catch (error) {
    if (operation === generation && hasSession()) toast(error.message, true);
  } finally {
    if (operation === generation) {
      acting = false;
      refreshControls();
    }
  }
}

async function rotateAll() {
  if (acting || loading || !hasSession()) return;
  const accepted = await confirmDialog({
    title: t("重新注册全部中继", "warp.rotateAllTitle"),
    message: t(
      "重新注册全部中继？每个中继都会重新注册并获得新的出口地址，已用额度计数全部替换；中继按顺序逐个执行，会持续几分钟。",
      "warp.rotateAllConfirm",
    ),
    confirmLabel: t("全部换新出口", "warp.rotateAll"),
    danger: true,
  });
  if (!accepted || !hasSession() || acting) return;
  const operation = generation;
  acting = true;
  refreshControls();
  try {
    await warpRelayAction(0, "rekey_all");
    if (operation !== generation || !hasSession()) return;
    $("#warp-error").textContent = "";
    loadError = "";
    toast(t("已开始全部重新注册；中继会逐个换新出口，页面上会陆续看到更新。", "warp.rotateAllDone"));
  } catch (error) {
    if (operation === generation && hasSession()) toast(error.message, true);
  } finally {
    if (operation === generation) {
      acting = false;
      refreshControls();
    }
  }
  if (operation === generation && hasSession()) await load();
}

async function applyScale() {
  if (acting || loading || !hasSession()) return;
  const input = $("#warp-scale");
  const raw = input.value.trim();
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < MIN_COUNT || parsed > MAX_COUNT) {
    $("#warp-error").textContent = t("池大小需在 1–64 之间。", "warp.scaleInvalid");
    return;
  }
  const count = parsed;
  input.value = count;
  const operation = generation;
  acting = true;
  refreshControls();
  try {
    const value = await scaleWarpRelayPool(count);
    if (operation !== generation || !hasSession()) return;
    data = value;
    loadError = "";
    $("#warp-error").textContent = "";
    render();
    toast(t("池大小已应用", "warp.scaled"));
  } catch (error) {
    if (operation !== generation || !hasSession()) return;
    $("#warp-error").textContent = error.message;
  } finally {
    if (operation === generation) {
      acting = false;
      refreshControls();
    }
  }
}

async function runAction(relay, action) {
  if (acting || !hasSession()) return;
  if (action === "rekey") {
    const accepted = await confirmDialog({
      title: t("重新注册中继", "warp.rekeyTitle"),
      message: t(
        `重新注册中继 ${relay.index}？当前出口地址和已用额度计数都会失效。`,
        "warp.rekeyConfirm",
        relay.index,
      ),
      confirmLabel: t("重新注册", "warp.rekey"),
      danger: true,
    });
    if (!accepted || !hasSession() || acting) return;
  }
  if (action === "remove") {
    const accepted = await confirmDialog({
      title: t("移除中继", "warp.removeTitle"),
      message: t(
        `移除中继 ${relay.index}？容器会被删除，之后可由“补齐池”重建。`,
        "warp.removeConfirm",
        relay.index,
      ),
      confirmLabel: t("移除", "common.remove"),
      danger: true,
    });
    if (!accepted || !hasSession() || acting) return;
  }
  const operation = generation;
  acting = true;
  refreshControls();
  try {
    await warpRelayAction(relay.index, action);
    $("#warp-error").textContent = "";
    loadError = "";
  } catch (error) {
    if (operation === generation && hasSession()) toast(error.message, true);
    return;
  } finally {
    if (operation === generation) {
      acting = false;
      refreshControls();
    }
  }
  if (operation === generation && hasSession()) await load();
}

export default {
  id: PAGE_ID,
  title: "WARP 中继",
  sub: "Docker WARP 中继池、观测出口与免费额度。",
  init() {
    build();
    $("#warp-ensure").addEventListener("click", ensurePool);
    $("#warp-rotate-all").addEventListener("click", rotateAll);
    $("#warp-scale-apply").addEventListener("click", applyScale);
    $("#warp-scale").addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        applyScale();
      }
    });
    renderMeta();
    refreshControls();
    onChange(() => {
      if (data) render();
      else renderMeta();
    });
  },
  show() {
    load();
    startTimer();
  },
  hide: stopTimer,
  refresh: load,
  reset() {
    generation++;
    stopTimer();
    data = null;
    loading = false;
    acting = false;
    loadError = "";
    $("#warp-rows").replaceChildren();
    $("#warp-meta").replaceChildren();
    $("#warp-error").textContent = "";
    $("#warp-scale").value = "";
    renderMeta();
    refreshControls();
  },
};
