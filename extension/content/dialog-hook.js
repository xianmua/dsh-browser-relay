// 主世界原生弹窗与禁导航钩子（document_start 先于页面脚本安装）：
// 任务期间拦截 alert/confirm/prompt——记录弹窗文本并自动应答，页面 JS 不被挂起；
// L2 及以下禁导航档位执行页面命令时再拦截 window.open / 跳转其他页面的链接点击；
// 任务外保持原样。与 loader.js（隔离世界）经 window.postMessage 双向通信。
(() => {
  const orig = { alert: window.alert, confirm: window.confirm, prompt: window.prompt, open: window.open };
  let on = false;
  let navOn = false;

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const ctl = e.data?.__dshDialogCtl;
    if (ctl) on = ctl.mode === "on";
    const navCtl = e.data?.__dshNavGuardCtl;
    if (navCtl) navOn = navCtl.mode === "on";
  });

  const report = (type, text, cancelled = false) => {
    try {
      window.postMessage({ __dshDialog: { type, text: String(text ?? ""), cancelled } }, "*");
    } catch {}
  };
  const reportNavBlock = (type, url) => {
    try {
      window.postMessage({ __dshNavBlock: { type, url: String(url ?? "").slice(0, 500) } }, "*");
    } catch {}
  };

  // 删除类确认弹窗不放行：页面常用原生 confirm 做删除护栏，命中删除词改自动取消
  const DELETE_RE = /删除|移除|清空|销毁|delete|remove/i;

  window.alert = (msg) => {
    if (on) return report("alert", msg);
    return orig.alert?.call(window, msg);
  };
  window.confirm = (msg) => {
    if (on) {
      const cancelled = DELETE_RE.test(String(msg ?? ""));
      report("confirm", msg, cancelled);
      return !cancelled; // 删除护栏自动取消，其余自动确认
    }
    return orig.confirm?.call(window, msg);
  };
  window.prompt = (msg, def) => {
    if (on) {
      report("prompt", msg);
      return def ?? "";
    }
    return orig.prompt?.call(window, msg, def);
  };
  window.open = function (...args) {
    if (navOn) {
      reportNavBlock("window.open", args[0]);
      return null;
    }
    return orig.open?.apply(window, args);
  };
  window.open.__dshOrig = (...args) => orig.open?.apply(window, args); // 面板自身附件/原图新窗口打开绕过禁导航
  // 禁导航档位：拦截会离开当前页面/新开标签页的链接点击（含 SPA 路由与 target=_blank）
  window.addEventListener(
    "click",
    (e) => {
      if (!navOn) return;
      const path = typeof e.composedPath === "function" ? e.composedPath() : [];
      if (path.some((n) => n?.id === "dsh-ai-host")) return; // 面板自身链接（附件/原图）不受限
      const a = path.find((n) => n?.nodeType === 1 && n.tagName === "A" && n.hasAttribute?.("href"));
      if (!a) return;
      const target = String(a.getAttribute("target") || "").toLowerCase();
      const rawHref = String(a.getAttribute("href") || "").trim();
      let leaves = !!target && target !== "_self";
      if (!leaves && rawHref && !/^(?:#|javascript:)/i.test(rawHref)) {
        try {
          const u = new URL(a.href, location.href);
          if (u.origin !== location.origin || u.pathname !== location.pathname || u.search !== location.search)
            leaves = true;
        } catch {}
      }
      if (!leaves) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      reportNavBlock("click", a.href || rawHref);
    },
    true,
  );
})();
