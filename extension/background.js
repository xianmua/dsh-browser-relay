// 工具栏图标切换悬浮窗；DNR 剥除目标页 CSP 响应头（放行 content script 对本地 relay 的直连 fetch）

// 工具栏图标点击：切换悬浮窗，成功后剥 CSP
chrome.action.onClicked.addListener((tab) => {
  if (!tab.id) return
  chrome.tabs.sendMessage(tab.id, { type: 'toggle-panel' }).then(() => {
    allowLocalLlm(tab.id)
  }, () => {
    // 没有 content script（未刷新页面/内部页面），角标提示刷新
    const tabId = tab.id
    chrome.action.setBadgeText({ text: '刷新', tabId })
    chrome.action.setBadgeBackgroundColor({ color: '#d93026', tabId })
    setTimeout(() => chrome.action.setBadgeText({ text: '', tabId }), 5000)
  })
})

// 对指定 tab 剥除 Content-Security-Policy 响应头（仅该 tab 生效，关 tab 自动清理）
function allowLocalLlm(tabId) {
  chrome.declarativeNetRequest
    .updateSessionRules({
      removeRuleIds: [tabId],
      addRules: [
        {
          id: tabId, // session rule id 与 tabId 一一对应
          priority: 1,
          condition: { tabIds: [tabId], resourceTypes: ['main_frame', 'sub_frame', 'xmlhttprequest'] },
          action: {
            type: 'modifyHeaders',
            responseHeaders: [{ header: 'Content-Security-Policy', operation: 'remove' }],
          },
        },
      ],
    })
    .catch(() => {})
}

chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId] }).catch(() => {})
})

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'open-options') {
    chrome.runtime.openOptionsPage()
  }
  // 扩展版 relay 普通 REST 代理：HTTP 内网页的页面源请求 127.0.0.1 会被 Chrome LNA 拦截
  // （not a secure context / loopback），扩展 SW 凭 host_permissions 发出的请求不受该限制
  if (msg?.type === 'relay-fetch') {
    ;(async () => {
      try {
        const r = await fetch(msg.url, {
          method: msg.method || 'GET',
          headers: msg.headers || {},
          body: msg.body,
          cache: 'no-store',
        })
        const body = await r.text()
        sendResponse({
          status: r.status,
          statusText: r.statusText,
          contentType: r.headers.get('content-type') || '',
          body,
        })
      } catch (e) {
        sendResponse({ error: String(e?.message ?? e ?? 'network error') })
      }
    })()
    return true
  }
  // execute_js CSP 兜底：content script 的 eval 被页面 CSP 拦时走 debugger 注入（不受 CSP 限制）
  if (msg?.type === 'dsh-exec-js' && sender.tab?.id) {
    const target = { tabId: sender.tab.id }
    ;(async () => {
      try {
        await chrome.debugger.attach(target, '1.3')
        const r = await chrome.debugger.sendCommand(target, 'Runtime.evaluate', {
          expression: `(async () => { ${msg.code} })()`,
          awaitPromise: true,
          returnByValue: true,
        })
        const ex = r?.exceptionDetails
        sendResponse(
          ex
            ? { ok: false, message: `❌ ${ex.exception?.description || ex.text || '执行异常'}` }
            : { ok: true, message: `✅ Executed JavaScript. Result: ${JSON.stringify(r?.result?.value)}` },
        )
      } catch (e) {
        sendResponse({ ok: false, message: `❌ ${e?.message ?? e}` })
      } finally {
        chrome.debugger.detach(target).catch(() => {})
      }
    })()
    return true
  }
})

// 扩展版 relay SSE 代理：content script 经长连接 Port 请求 /task/:id/stream，
// SW 发起 fetch 并读取 response.body 逐块转发；relay 15s 心跳帧同时防止 SW 空闲回收。
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'dsh-relay-sse') return
  let ac = null
  let closed = false
  const safePost = (m) => {
    if (closed) return
    try {
      port.postMessage(m)
    } catch {
      closed = true
    }
  }
  const abort = () => {
    closed = true
    try {
      ac?.abort()
    } catch {}
  }
  port.onDisconnect.addListener(abort)
  port.onMessage.addListener((msg) => {
    if (closed || !msg || msg.type !== 'start' || ac) return
    ac = new AbortController()
    ;(async () => {
      try {
        const r = await fetch(msg.url, {
          method: 'GET',
          headers: msg.headers || {},
          cache: 'no-store',
          signal: ac.signal,
        })
        const contentType = r.headers.get('content-type') || ''
        if (!r.ok) {
          let body = ''
          try {
            body = await r.text()
          } catch {}
          safePost({ type: 'open', status: r.status, statusText: r.statusText, contentType, body })
          safePost({ type: 'end' })
          return
        }
        safePost({ type: 'open', status: r.status, statusText: r.statusText, contentType })
        if (!r.body) {
          safePost({ type: 'end' })
          return
        }
        const reader = r.body.getReader()
        const decoder = new TextDecoder()
        for (;;) {
          const { value, done } = await reader.read()
          if (closed) {
            try {
              await reader.cancel()
            } catch {}
            return
          }
          if (done) break
          if (value?.length) {
            const data = decoder.decode(value, { stream: true })
            if (data) safePost({ type: 'chunk', data })
          }
        }
        safePost({ type: 'end' })
      } catch (e) {
        if (closed || ac.signal.aborted) return
        safePost({ type: 'error', message: String(e?.message ?? e ?? 'network error') })
      }
    })()
  })
})
