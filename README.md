# Fumiha Hub 文羽面板

所有 Fumiha 系列 Home Assistant 集成的**共享侧边栏壳**——框架归壳、页留模组：壳负责导航、设计令牌与页面加载，各集成自带页面模块并注册进壳，侧边栏只占一个入口。架构参考环世界 FumihaCodex 的 Web 宿主（目录驱动 UI / rev 门 / 单一路由 / provider 徽标）。

> 语言说明：面板 UI 文案以中文为主（作者单语运营）；集成配置流提供 en/zh-Hans 两份翻译，en 为英文文案。

## 安装（HACS）

1. HACS → 自定义存储库 → 仓库 `SagisawaTsubasa/FumihaHub`，类别 `integration`
2. 安装后重启 HA，添加集成「Fumiha Hub 文羽面板」（单全局条目）
3. 侧边栏出现「文羽面板」

## 页面接入（集成开发者）

集成**不 import** 本包，契约只有两个字符串常量 + 一个 dict（完整生命周期契约见
`custom_components/fumiha_hub/registry.py` 模块文档）。**先探针、后写入**：
键存在 ⇔ 壳条目已加载且未删除——绝不要自己 `setdefault` 创建这个 dict（那会让
之后的探针永远为真，无壳环境下页面不可达）：

```python
PAGE_ID = "<provider>.<page>"

def _register_page(hass) -> None:
    # async_setup_entry 尾部调用；壳加载顺序竞态可在 EVENT_HOMEASSISTANT_STARTED
    # 时重判一次（lux_balance web.py 是参考实现）
    if "fumiha_hub_registry" in hass.data:
        # 壳在场：写描述符，壳的页签自动出现
        hass.data["fumiha_hub_registry"][PAGE_ID] = {
            "id": PAGE_ID,                      # 首段 = 页签 provider 徽标
            "title": "页面标题",
            "icon": "mdi:...",                  # 预留
            "order": 10,                        # 越小越靠前
            "version": "<你的 manifest 版本>",   # module_url 缓存戳
            "module_url": "/<domain>/page.js?ver=<版本>",  # 集成自己的静态路径
            "element": "<provider>-page",       # 模块定义的自定义元素名
        }
        hass.bus.async_fire("fumiha_hub_page_changed", {"id": PAGE_ID, "action": "register"})
    else:
        # 壳缺席：回落注册你自己的独立侧边栏面板（frontend.async_register_built_in_panel）
        ...

def _unregister_page(hass) -> None:
    # async_unload_entry（最后一个条目卸载时）调用；与注册模式对称
    if "fumiha_hub_registry" in hass.data:
        hass.data["fumiha_hub_registry"].pop(PAGE_ID, None)
        hass.bus.async_fire("fumiha_hub_page_changed", {"id": PAGE_ID, "action": "unregister"})
    else:
        # frontend.async_remove_panel(...)
        ...
```

页面模块（ES module，经壳 `import()` 动态加载）：

```js
window.FUMIHA.kit.defineOnce("<provider>-page",
  class extends HTMLElement {
    set hass(h) { ... }          // 壳会持续转发 hass
    connectedCallback() { ... }  // window.FUMIHA.kit.addTokens(this.shadowRoot)
    disconnectedCallback() { ... } // 停掉 startPolling 的定时器
  });
```

**满高嵌入契约（v0.1.4 起）**：壳把页面元素按 `height:100%; overflow-y:auto`
挂载——滚动条落页面元素自身，壳内容区零竖向滚动条。`height`/`overflow` 只对
块级盒生效，因此页面元素必须计算为 `display: block`：link 壳 tokens.css 的
页面由其 `:host{display:block}` 保证；**自带样式、不 link tokens.css 的页面
必须自行声明 `:host{display:block;height:100%}`**，否则满高静默失效、滚动条
退回壳层（壳每次挂载做一次性探测，元素仍为 `display:inline` 时 `console.warn`
指名；详见 `custom_components/fumiha_hub/registry.py` 模块文档）。

lux_balance 的 `web.py` 是按本契约实现的参考（双路径 + started 自愈 +
模式重判）。

### 已知边界

- **移动端**：HA 的 `panel_custom` 面板不自带顶栏——v0.1.2 起壳在窄屏（侧边栏收起）时自绘「☰」按钮打开侧边栏（派发官方 `hass-toggle-menu` 事件）。Android Companion App v5+ 对该事件有社区报告的失效案例，如遇请用侧边栏原生入口并反馈。
- **运行期删除壳集成**：消费方页面短暂不可达，消费方重载后回落为独立侧边栏面板（见接入契约）。

## 开发

```bash
python tests/smoke.py        # L1：stub HA 树冒烟（无需安装 HA）
python dev/serve.py          # L2/L3：http://127.0.0.1:8770 离线壳（mockHass）
python dev/test_panel.py     # L2：Playwright 冒烟 + dev/shots/ 截图（需 playwright）
```

`mockup/shell.html` 双击可开，静态检查壳观感（真 tokens.css）。

## 路线

- P0 壳骨架（本版）
- P1 lux_balance 页 / P2 auto_night_light 页 / P3 Stockroom 迁入 / P4 WHA 迁入

## 版本历史

- **V0.3.1（2026-12-04，家族 R1 修复批 F 腿 TF1+TF2）**：tokens.css 同步清单实证化——头注与 .cx-note 同步声明从「双仓」更正为**四仓在役同步面**（本仓=canonical 源+FumihaLighting+Stockroom+WHA-State-Scanner，改任一侧必须四仓逐字同步并各 bump 版本），lux_balance/auto_night_light 两份 540 行旧代副本（2026-10-14 退役）明示豁免出同步面、不得回填新代；新增 `dev/check_tokens_sync.py` 四仓 sha256+filecmp 对拍常驻门（drift 即 exit 1，每次 tokens.css 编辑后运行；四份 kit.js 附带哈希作观察面不强制同代）。壳 `_boot()` 双写判据字段 `window.FUMIHA.shellTokensHref`（唯一写者=壳，页面据此判「壳在场」）——`tokensHref` 保留为退役 lux/ANL kit 兼容载荷，任何人可写、不作判据（SR-BLUCIAN-133 R1 [1]）。门首跑绿：四份副本 sha256 d21afc29…逐字全同。
