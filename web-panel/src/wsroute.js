// 工作空间路由匹配（纯函数，无 DOM 依赖，便于 node 直测）：
// data-workspace 传 JSON「路由→工作空间目录」映射时，按当前页面路由（pathname+hash）命中目录，
// 实现业务系统多模块映射多工作空间；非 JSON 字符串仍按单路径处理，零行为变化。

// 规范化匹配源：pathname + hash（去 "#"）拼后截掉 query；
// 保证以 "/" 开头（hash 路由首段可能无斜杠），结果空串归一为 "/"，除根 "/" 外去尾斜杠
export function normalizeLoc(pathname, hash) {
  let s = (pathname + hash.replace(/^#/, "")).split("?")[0];
  s = s.replace(/\/{2,}/g, "/"); // 拼接可能产生重复斜杠（如 pathname "/" + hash "#/x"），归一为单斜杠
  if (!s.startsWith("/")) s = "/" + s;
  if (s.length > 1) s = s.replace(/\/+$/, "");
  return s || "/";
}

// 按规范化路由 route 在 map（{路由: 目录}）中命中目录值；
// 精确匹配 > 尾部通配「前缀/*」（"/behavior/*" 命中 "/behavior" 本身与 "/behavior/xxx/yyy"），
// 多条通配命中取最长前缀，无命中返回 undefined；不支持任意位置 *
export function matchRoute(map, route) {
  if (!map || typeof map !== "object") return undefined;
  if (Object.prototype.hasOwnProperty.call(map, route)) return map[route]; // 精确匹配优先
  let best = null; // 最长前缀通配命中（键去 "/*" 后的前缀）
  for (const k of Object.keys(map)) {
    if (!k.endsWith("/*")) continue;
    const prefix = k.slice(0, -2);
    if ((route === prefix || route.startsWith(prefix + "/")) && (!best || prefix.length > best.length))
      best = prefix;
  }
  return best === null ? undefined : map[best + "/*"];
}

// 解析 data-workspace 属性值：非字符串或首字符非 "{" → 单路径（{map:null}，零行为变化）；
// JSON.parse 成功且为纯对象、所有值为非空字符串 → {map}；
// 否则（解析失败 / 非纯对象 / 值不合法）→ {map:null, invalid:true} 供调用方 warn 后回退单路径
export function parseWorkspaceMap(raw) {
  if (typeof raw !== "string" || !raw.startsWith("{")) return { map: null };
  try {
    const v = JSON.parse(raw);
    if (
      v &&
      typeof v === "object" &&
      !Array.isArray(v) &&
      Object.values(v).every((x) => typeof x === "string" && x !== "")
    )
      return { map: v };
  } catch {} // JSON 语法错误（含 Windows 反斜杠路径）走下方 invalid
  return { map: null, invalid: true };
}
