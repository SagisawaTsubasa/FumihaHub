/* ==========================================================================
 * Fumiha Hub shell — the single sidebar entry for all Fumiha pages.
 *
 * Directory-driven UI ported from the Codex web shell, trimmed to what an
 * HA panel needs:
 *   - the single route is location.hash (#pn=<page id>); refresh and share
 *     keep the position;
 *   - the directory is polled with the Codex trio: rev gate (unchanged rev
 *     never re-renders tabs), single-flight guard (no request pileup),
 *     hidden-tab skip;
 *   - pages are ES modules served by their own integration and lazy
 *     imported here; a module defines the custom element named by its
 *     descriptor. The shell owns navigation, tokens and loading — pages own
 *     everything else (框架归壳、页留模组).
 *
 * Page module contract (see also registry.py):
 *   window.FUMIHA.kit.defineOnce("lux-balance-page",
 *     class extends HTMLElement { set hass(h) {...} ... });
 * Descriptor: {id, title, icon?, order?, version, module_url, element}.
 * ========================================================================== */

const STATIC_BASE = "/fumiha_hub";
const DIRECTORY_URL = "/api/fumiha_hub/panels";
const TAB_SETTINGS_URL = "/api/fumiha_hub/tab_settings";
const POLL_MS = 5000;
const HASH_RE = /pn=([A-Za-z0-9_.-]+)/;

/* Own module URL carries the hub version as ?ver= — reuse it for the kit
 * and tokens so all three release together (WHA-F-052 lesson: every asset
 * must inherit the cache buster). */
const SELF_VER = new URL(import.meta.url).search;

class FumihaHubPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._dir = null;          // last directory payload {dir_rev, panels}
    this._renderedRev = null;  // rev gate: last rev rendered into the tab strip
    this._renderedSel = null;  // rev gate: last selection rendered
    this._sel = null;          // selected page id
    this._pageHost = null;
    this._tabHost = null;
    this._metaHost = null;
    this._lamp = null;
    this._age = null;
    this._rev = null;
    this._content = null;
    this._stopPoll = null;
    this._stopClock = null;
    this._lastOk = 0;
    this._conn = "idle";       // idle | ok | err
    this._pollInFlight = false;
    this._importSeq = 0;       // stale-import race guard
    this._mountedElement = null;
    this._mountedVersions = new Map(); // element name -> version first mounted
    this._lastKnownIds = new Set(); // recently served page ids (reload window)
    this._onHash = this._onHash.bind(this);
  }

  set hass(value) {
    const first = !this._hass;
    this._hass = value;
    const lang = value && value.language ? value.language : "zh-Hans";
    window.FUMIHA = window.FUMIHA || {};
    window.FUMIHA.lang = String(lang).toLowerCase().startsWith("zh") ? "zh" : "en";
    // HA may inject hass after connect; react immediately so the first
    // directory poll does not wait out the interval (Stockroom lesson).
    if (first && this.isConnected) this._poll();
    if (this._mountedElement) this._mountedElement.hass = value;
  }

  get hass() {
    return this._hass;
  }

  set route(value) {
    // HA path routing is unused; the single route is the hash below.
  }

  set narrow(value) {
    // HA injects this on panel elements (true when the sidebar is
    // collapsed/mobile: media query 870px + dockedSidebar=always_hidden).
    // FXH-F-033: panel_custom renders NO app bar — without our own menu
    // button there is no way to reopen the sidebar on a phone.
    this._narrow = !!value;
    if (this._menuBtn) {
      // F-604（FXH R1 首审）："" = 删除 inline 声明回落样式表 display:none，
      // 菜单按钮 narrow 时永不显示（F-033 修复实际无效的既有缺陷）——显式
      // 写 inline-flex 让 inline 声明压过样式表。
      this._menuBtn.style.display = this._narrow ? "inline-flex" : "none";
    }
  }

  get narrow() {
    return !!this._narrow;
  }

  connectedCallback() {
    // A hass assignment that landed before custom-element upgrade created an
    // own property shadowing the prototype setter — re-route it through the
    // setter or the shell would never see hass (dead polls, blank shell).
    if (Object.prototype.hasOwnProperty.call(this, "hass")) {
      const early = this.hass;
      delete this.hass;
      this.hass = early;
    }
    const root = this.shadowRoot;
    root.innerHTML = "";
    if (!window.FUMIHA || !window.FUMIHA.kit) {
      this._injectKit(() => this._boot());
      return;
    }
    this._boot();
  }

  disconnectedCallback() {
    // Kill any in-flight import immediately: its seq check would otherwise
    // pass and mount into a detached DOM (FXH-F-001/F-002).
    this._importSeq += 1;
    if (this._stopPoll) this._stopPoll();
    if (this._stopClock) this._stopClock();
    window.removeEventListener("hashchange", this._onHash);
    this._stopPoll = null;
    this._stopClock = null;
  }

  /* ---- boot ------------------------------------------------------------- */

  _injectKit(onReady) {
    const s = document.createElement("script");
    s.src = STATIC_BASE + "/kit.js" + SELF_VER;
    s.onload = () => {
      // The element may have been detached while the script was loading —
      // booting then would start timers and a window listener on a node
      // nobody can see (FXH-F-002). Reconnect re-runs connectedCallback,
      // which finds the kit ready and boots properly.
      if (this.isConnected) onReady();
    };
    s.onerror = () => {
      // 错误必须响: without the kit we cannot render a proper error card —
      // fall back to a bare shadow message.
      this.shadowRoot.innerHTML =
        '<div style="font:13px sans-serif;padding:24px;color:#c62828">' +
        "文羽面板加载失败：kit.js 无法加载（" + s.src + "）</div>";
    };
    document.head.appendChild(s);
  }

  _boot() {
    const kit = window.FUMIHA.kit;
    // Idempotent: a reconnect after kit-assisted boot must not stack a
    // second set of timers (FXH-F-002).
    if (this._stopPoll) this._stopPoll();
    if (this._stopClock) this._stopClock();
    window.removeEventListener("hashchange", this._onHash);

    const root = this.shadowRoot;
    root.innerHTML = "";
    // Pages read this when linking the stylesheet: all three shell assets
    // release together under the same ?ver= cache buster (FXH-F-004,
    // WHA-F-052 lesson).
    // shellTokensHref is the "shell present" criterion with exactly one
    // writer (this shell _boot) — pages must gate on it, never on
    // tokensHref, which any page in the window can write
    // (SR-BLUCIAN-133 R1 [1]).
    window.FUMIHA.shellTokensHref = STATIC_BASE + "/tokens.css" + SELF_VER;
    // shortcut: tokensHref stays a payload field for the retired lux/ANL
    // verbatim kits (they still read it); drop this dual write once those
    // kits are cleared out for good.
    window.FUMIHA.tokensHref = STATIC_BASE + "/tokens.css" + SELF_VER;
    kit.addTokens(root);

    // Reset render-gate state: reconnect reuses the same element instance,
    // and stale gates would suppress the rebuild into the fresh DOM
    // (FXH-F-001 — the Stockroom "empty shell after reconnect" lesson).
    this._dir = null;
    this._renderedRev = null;
    this._renderedSel = null;
    this._sel = null;
    this._lastKnownIds = new Set();
    this._unmount();

    this._lamp = kit.el("span", { class: "fx-lamp", title: "连接状态" });
    this._age = kit.el("span", { text: "—" });
    this._rev = kit.el("span", { text: "" });
    this._metaHost = kit.el("div", { class: "fx-meta" }, this._lamp, this._age, this._rev);
    // Mobile sidebar opener (FXH-F-033): panel_custom gets no app bar from
    // HA, and the drawer only supports swipe-to-CLOSE — without this button
    // a phone has no way back to the sidebar. hass-toggle-menu (bubbles +
    // composed) is the official cross-shadow signal the shell listens for.
    this._menuBtn = kit.el("button", {
      class: "fx-menubtn",
      "aria-label": "打开侧边栏",
      title: "打开侧边栏",
      text: "☰",
      onclick: () => {
        this.dispatchEvent(
          new CustomEvent("hass-toggle-menu", {
            bubbles: true,
            composed: true,
            detail: { open: true },
          })
        );
      },
    });
    this._menuBtn.style.display = this._narrow ? "inline-flex" : "none";
    // A2（FXH 2026-11-15）：标签页设置入口——齿轮常驻顶栏（复用 .fx-menubtn
    // 类样式；narrow 显隐只由 JS 管辖菜单按钮的 inline display，齿轮不受
    // 影响）。existing .fx-menubtn 查询（narrow 测试）仍先命中菜单按钮。
    const gearBtn = kit.el(
      "button",
      {
        class: "fx-menubtn fx-gearbtn",
        "aria-label": "标签页设置",
        title: "标签页设置",
        text: "⚙",
        onclick: () => this._openTabSettings(),
      }
    );
    // F-603（FXH R1 首审）：.fx-menubtn 样式表规则含 display:none——齿轮必须
    // 显式给 inline display，否则计算样式恒 none 整体不可达（L2 程序化
    // click() 会假绿，断言已改读 computed style）。不动 tokens.css（双仓
    // 同步件，R4）：齿轮独占的显示值走 inline。
    gearBtn.style.display = "inline-flex";
    const topbar = kit.el(
      "header",
      { class: "fx-topbar" },
      this._menuBtn,
      kit.el("h1", { text: "文羽面板" }),
      this._metaHost,
      gearBtn
    );

    this._tabHost = kit.el("nav", { class: "fx-tabs", role: "tablist", "aria-label": "页面" });
    this._content = kit.el("div", { class: "fx-content", role: "tabpanel", "aria-label": "页面内容" });
    this._pageHost = kit.el("div", { class: "fx-page" });
    this._content.appendChild(this._pageHost);

    root.append(
      kit.el("div", { class: "fx-shell" }, topbar, this._tabHost, this._content)
    );

    window.addEventListener("hashchange", this._onHash);
    this._stopPoll = kit.startPolling(() => this._poll(), POLL_MS);
    this._stopClock = kit.startPolling(() => this._renderAge(), 1000);
    // Zero panels + no hash never reaches _select via _ensureSelection
    // (wanted === first === null): render the empty-state card up front so
    // the content area is never blank (FXH-F-019). The first poll replaces
    // it once a directory arrives.
    if (this._sel === null) this._mount();
    this._poll();
  }

  /* ---- directory --------------------------------------------------------- */

  async _poll() {
    // set hass may run before kit.js finished loading and it seeds an empty
    // window.FUMIHA — guard on the kit itself, not just the namespace.
    if (
      this._pollInFlight ||
      !this._hass ||
      !window.FUMIHA ||
      !window.FUMIHA.kit ||
      !this.isConnected // align with the WHA panel: never poll while detached
    ) {
      return;
    }
    this._pollInFlight = true;
    const kit = window.FUMIHA.kit;
    try {
      const dir = await kit.api(this._hass).get(DIRECTORY_URL);
      // Shape-check before trusting the payload: a 200 with a non-JSON body
      // (reverse proxy interference) or a missing field must land in the
      // error path, never silently degrade to an empty directory with a
      // green lamp (FXH-F-005).
      if (
        !dir ||
        typeof dir !== "object" ||
        typeof dir.dir_rev !== "number" ||
        !Array.isArray(dir.panels)
      ) {
        throw new Error("目录响应格式非法（缺 dir_rev/panels）");
      }
      this._conn = "ok";
      this._lastOk = Date.now();
      const revChanged = !this._dir || dir.dir_rev !== this._dir.dir_rev;
      this._dir = dir;
      if (revChanged) {
        // Snapshot what the PREVIOUS directory knew before re-rendering:
        // _renderTabs overwrites _lastKnownIds with the new panel list, and
        // the reload-window decision needs the old set (FXH-F-025).
        const wasKnown = this._lastKnownIds;
        this._renderTabs();
        this._ensureSelection(wasKnown);
      }
      this._renderMeta();
    } catch (err) {
      this._conn = "err";
      this._renderMeta();
      console.error("[fumiha-hub] directory poll failed:", err);
    } finally {
      this._pollInFlight = false;
    }
  }

  _renderMeta() {
    if (!this._lamp) return;
    this._lamp.className =
      "fx-lamp " + (this._conn === "ok" ? "ok" : this._conn === "err" ? "err breath" : "");
    this._lamp.title =
      this._conn === "ok" ? "目录正常" : this._conn === "err" ? "目录不可达" : "未连接";
    if (this._conn === "ok" && this._lastOk) {
      const s = Math.max(0, Math.round((Date.now() - this._lastOk) / 1000));
      this._age.textContent = s + "s前";
    } else if (this._conn !== "ok") {
      this._age.textContent = "—";
    }
    this._rev.textContent = this._dir ? "r" + this._dir.dir_rev : "";
  }

  _renderAge() {
    if (this._conn === "ok" && this._lastOk) this._renderMeta();
  }

  _renderTabs() {
    if (!this._tabHost || !this._dir) return;
    const kit = window.FUMIHA.kit;
    // Gate on both rev and selection: a pure re-select must still update
    // aria-selected even when the directory rev is unchanged.
    if (this._renderedRev === this._dir.dir_rev && this._renderedSel === this._sel) return;
    this._renderedRev = this._dir.dir_rev;
    this._renderedSel = this._sel;
    this._tabHost.replaceChildren();
    const panels = this._dir.panels;
    // "Current known set" — every rendered directory (empty or not)
    // overwrites it; _poll snapshots the PREVIOUS value for the
    // reload-window decision (FXH-F-025).
    this._lastKnownIds = new Set(panels.map((p) => p.id));
    if (!panels.length) {
      this._tabHost.append(
        kit.el("span", {
          class: "fx-empty",
          style: { padding: "6px 12px" },
          text: "尚无页面注册",
        })
      );
      return;
    }
    for (const p of panels) {
      const badgeText = String(p.id).split(".")[0];
      this._tabHost.append(
        kit.el(
          "button",
          {
            class: "fx-tab",
            role: "tab",
            "aria-selected": p.id === this._sel ? "true" : "false",
            "data-page-id": p.id,
            onclick: () => { location.hash = "pn=" + p.id; },
          },
          kit.el("span", { class: "fx-badge", text: badgeText }),
          String(p.title)
        )
      );
    }
  }

  _selectedFromHash() {
    const m = HASH_RE.exec(location.hash || "");
    return m ? m[1] : null;
  }

  _ensureSelection(wasKnown) {
    if (!this._dir) return;
    const panels = this._dir.panels;
    const wanted = this._selectedFromHash();
    if (wanted && panels.some((p) => p.id === wanted)) {
      this._select(wanted);
      return;
    }
    // A page id the PREVIOUS directory served but that just vanished is
    // almost certainly an integration mid-reload (unregister → register
    // within seconds). Hold the current selection for exactly this one
    // directory change (LX-F-011 / FXH-F-025): the next rev change without
    // the page back takes the normal fallback below. A directory that went
    // fully empty still gets the honest empty-state card instead of a
    // zombie mount.
    if (wanted && wasKnown && wasKnown.has(wanted)) {
      if (panels.length) return;
      this._select(null);
      return;
    }
    // Unknown or missing deep link: fall back to the first tab and make the
    // URL shareable. A same-value hash write never fires hashchange.
    const first = panels.length ? panels[0].id : null;
    if (wanted !== first) {
      if (first) location.hash = "pn=" + first;
      else if (wanted) this._select(null);
    }
  }

  _onHash() {
    if (!this._dir) return; // first poll will route
    this._ensureSelection();
  }

  _select(pageId) {
    // null is a real state (zero panels registered): it must still mount so
    // the empty-state card renders instead of a blank content area
    // (FXH-F-007).
    if (this._sel === pageId && pageId !== null) return;
    this._sel = pageId;
    this._renderTabs(); // update aria-selected
    this._mount();
  }

  /* ---- page mounting ------------------------------------------------------ */

  /* ---- A2 tab settings（FXH 2026-11-15）-----------------------------------
   * 标签页设置弹窗（决策 4）：每行=标题输入框+上移/下移+恢复默认标题；
   * 全局保存发全量覆盖层（服务端 normalize_overrides 把与基值相等的键归
   * 零）；顺序=保存时的视觉序（稠密 1..N，所见即所得）；恢复全部默认=
   * 确认后 POST {} 清空覆盖层。弹窗样式全内联——tokens.css 是 FumihaHub/
   * FumihaLighting 双仓逐字同步件（R4），壳独占的弹窗样式不进共享件。 */
  _openTabSettings() {
    const kit = window.FUMIHA.kit;
    const panels = this._dir && this._dir.panels;
    if (!panels || !panels.length) {
      kit.toast(this.shadowRoot, "目录未加载，暂无可设置项", { isError: true });
      return;
    }
    const defaults = this._dir.defaults || {};
    const dlg = document.createElement("dialog");
    dlg.className = "fx-dialog fx-tabprefs";

    const move = (rowEl, dir) => {
      if (dir < 0) {
        const prev = rowEl.previousElementSibling;
        if (prev) rowEl.parentNode.insertBefore(rowEl, prev);
      } else {
        const next = rowEl.nextElementSibling;
        if (next) rowEl.parentNode.insertBefore(next, rowEl);
      }
      // F-606（FXH R1 首审）：行首序号跟随实时 DOM 序，否则上移后编号
      // 与保存顺序自相矛盾（save 按 listHost.children 取实时序）。
      [...listHost.children].forEach((el, i) => {
        el.firstElementChild.textContent = String(i + 1);
      });
    };
    const btnStyle = { flex: "none", padding: "4px 9px" };

    const rows = panels.map((p, idx) => {
      const baseTitle = (defaults[p.id] && defaults[p.id].title) || p.title;
      const input = kit.el("input", {
        type: "text",
        value: p.title,
        maxlength: "80",
        "aria-label": "标题 " + p.title,
        style: {
          flex: "1", minWidth: "0", padding: "4px 8px",
          border: "1px solid var(--fx-edge)", borderRadius: "6px",
          background: "var(--fx-panel)", color: "inherit", font: "inherit",
          fontSize: "13px",
        },
      });
      const row = kit.el(
        "div",
        { class: "fx-prefrow", style: { display: "flex", alignItems: "center", gap: "8px", marginBottom: "8px" } },
        kit.el("span", {
          style: { flex: "none", minWidth: "20px", textAlign: "right",
                   color: "var(--secondary-text-color, #888)", fontSize: "12px" },
        }, String(idx + 1)),
        input,
        kit.el("button", { class: "cx-btn", style: btnStyle, title: "上移",
                           "aria-label": "上移 " + p.title, onclick: () => move(row, -1) }, "↑"),
        kit.el("button", { class: "cx-btn", style: btnStyle, title: "下移",
                           "aria-label": "下移 " + p.title, onclick: () => move(row, 1) }, "↓"),
        kit.el("button", { class: "cx-btn", style: btnStyle, title: "恢复默认标题",
                           "aria-label": "恢复默认 " + p.title,
                           onclick: () => { input.value = baseTitle; } }, "默认"),
      );
      return { id: p.id, input, baseTitle, row };
    });

    const listHost = kit.el("div", { style: { margin: "10px 0" } });
    rows.forEach((r) => listHost.appendChild(r.row));

    const saveBtn = kit.el("button", { class: "cx-btn primary save-btn", onclick: () => save() }, "保存");
    const resetAllBtn = kit.el("button", { class: "cx-btn reset-all-btn", onclick: () => resetAll() }, "恢复全部默认");
    const cancelBtn = kit.el("button", { class: "cx-btn", onclick: () => dlg.close() }, "取消");

    const save = async () => {
      const overrides = {};
      // 顺序取自实时 DOM 序（rows 数组不追踪 move() 的 DOM 移动）：
      // 上移/下移后 listHost.children 即所见即所得的最终排布。
      const byRow = new Map(rows.map((r) => [r.row, r]));
      let seq = 0;
      for (const rowEl of listHost.children) {
        const r = byRow.get(rowEl);
        if (!r) continue;
        const entry = { order: ++seq };
        const title = r.input.value.trim();
        // F-608（FXH R1 首审）：空标题与 normalize_overrides 的 400 契约
        // 对齐——静默回落默认会让用户以为保存成功（错误必须响）。
        if (!title) {
          kit.toast(dlg, "标题不能为空", { isError: true });
          r.input.focus();
          return;
        }
        if (title !== r.baseTitle) entry.title = title;
        overrides[r.id] = entry;
      }
      saveBtn.disabled = true;
      try {
        await kit.api(this._hass).post(TAB_SETTINGS_URL, overrides);
      } catch (err) {
        saveBtn.disabled = false;
        // F-607：弹窗在 top layer，toast 落壳根会被 ::backdrop 压暗甚至盖
        // 住——挂 dlg 内保证可见。
        kit.toast(dlg, "保存失败：" + (err && err.message ? err.message : err), { isError: true });
        return;
      }
      dlg.close();
      kit.toast(this.shadowRoot, "标签设置已保存 ✓");
      this._poll();
    };

    const resetAll = async () => {
      const ok = await kit.confirmDialog(this.shadowRoot, {
        title: "恢复全部默认",
        text: "清除全部自定义标题与排序，回到各集成注册的默认值？",
        confirmLabel: "恢复",
      });
      if (!ok) return;
      try {
        await kit.api(this._hass).post(TAB_SETTINGS_URL, {});
      } catch (err) {
        kit.toast(dlg, "恢复失败：" + (err && err.message ? err.message : err), { isError: true });  // F-607：top layer 内可见
        return;
      }
      dlg.close();
      kit.toast(this.shadowRoot, "已恢复默认 ✓");
      this._poll();
    };

    dlg.append(
      kit.el("div", { style: { fontWeight: "600", marginBottom: "4px" } }, "标签页设置"),
      kit.el("div", {
        style: { fontSize: "12px", color: "var(--secondary-text-color, #888)", marginBottom: "6px" },
      }, "顺序按下方排布从上到下保存；保存后立即生效。"),
      listHost,
      kit.el("div", { style: { display: "flex", gap: "8px", justifyContent: "flex-end", alignItems: "center" } },
        resetAllBtn, cancelBtn, saveBtn)
    );
    dlg.addEventListener("close", () => dlg.remove());
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); dlg.close(); });
    this.shadowRoot.appendChild(dlg);
    if (typeof dlg.showModal === "function") {
      dlg.showModal();
    } else {
      dlg.remove();
      kit.toast(this.shadowRoot, "浏览器不支持对话框", { isError: true });
      return;
    }
    if (rows.length) rows[0].input.focus();
  }

  async _mount() {
    const kit = window.FUMIHA.kit;
    const seq = ++this._importSeq;
    this._unmount();

    const page = this._sel && this._dir
      ? this._dir.panels.find((p) => p.id === this._sel)
      : null;
    if (!page) {
      this._pageHost.replaceChildren(
        kit.el("div", {
          class: "fx-empty",
          text: "尚无页面注册 — 安装并配置带面板的集成后自动出现",
        })
      );
      return;
    }

    this._pageHost.replaceChildren(
      kit.el("div", { class: "fx-empty", text: "加载 " + page.title + " …" })
    );

    try {
      await import(page.module_url);
      if (seq !== this._importSeq) return; // a newer mount took over
      if (!customElements.get(page.element)) {
        throw new Error("模块未注册元素 <" + page.element + ">");
      }
    } catch (err) {
      if (seq !== this._importSeq) return;
      console.error("[fumiha-hub] page import failed:", page.module_url, err);
      this._pageHost.replaceChildren(
        kit.el("div", { class: "fx-body" },
          kit.errorCard(String(err && err.message ? err.message : err), () => this._mount())
        )
      );
      return;
    }

    // Same element name under a different module version (deploy while the
    // tab is open): customElements cannot re-define, so a hard refresh is
    // the only correct recovery — surface it instead of running stale code.
    const mountedAt = this._mountedVersions.get(page.element);
    if (mountedAt && mountedAt !== page.version) {
      this._pageHost.replaceChildren(
        kit.el("div", { class: "fx-body" },
          kit.errorCard(
            "页面已从 " + mountedAt + " 更新到 " + page.version + "，需要刷新浏览器后生效。",
            () => location.reload(),
            "刷新"
          )
        )
      );
      return;
    }

    const pageEl = document.createElement(page.element);
    pageEl.hass = this._hass;
    // 满高嵌入契约（壳侧半边，步骤 1 真机诊断后落地）：壳 .fx-page 已定满高
    // （tokens.css），页面元素在此统一设满高+纵向内滚——壳层 .fx-content 从此
    // 零竖向滚动条，滚动条落子面板元素自身。用 inline 而非共享 class：对不
    // link tokens.css 的页面（stockroom/sensor_switch_controller 自带样式）
    // 同样生效，且优先级高于页面任何非 !important 样式，契约不被意外覆盖；
    // sticky 表头/fixed toast/top-layer dialog 行为均不受滚动容器变更影响。
    // 前提（页面半边契约，FXH R1 #2）：页面元素必须是块级盒——height/overflow
    // 对 inline 盒静默失效。link tokens.css 的页面由 tokens.css 的
    // :host{display:block} 保证；自带样式的页面（stockroom/WHA 形态）须自行
    // 声明 :host{display:block}（接入契约见 registry.py / README）。漏写时
    // 无任何报错，_checkFullHeightContract 负责一次性探测并告警。
    // 独立模式（panel_custom 直挂、无壳）不经过此处，行为不变。
    pageEl.style.height = "100%";
    pageEl.style.overflowY = "auto";
    // A1（FXH 2026-11-15）：页面滚到顶/头后触摸拖动的滚动链上抛，是长页
    // 面在壳外触发 document 橡皮筋的另一来源——contain 收在页面元素自身
    //（壳侧 .fx-shell/.fx-tabs 的 overscroll-behavior:none 管壳面）。
    pageEl.style.overscrollBehavior = "contain";
    this._mountedElement = pageEl;
    this._mountedVersions.set(page.element, page.version);
    this._pageHost.replaceChildren(pageEl);
    this._checkFullHeightContract(pageEl, page.element);
  }

  /* 满高契约自检（FXH R1 #2）：inline height/overflow 对 inline 盒静默失效——
   * 页面漏写 :host{display:block} 时唯一症状是滚动条退回壳层，无异常无日志。
   * 挂载后一帧做一次性探测，computed display 仍为 inline 就 console.warn 指名
   * 元素。tokens.css 经 <link> 异步加载，就绪前 computed display 会短暂
   * inline：探测时若 shadow 里还有未就绪的样式表 link（link.sheet 为空），
   * 把判定推迟到其 load/error 之后复核，避免误报。一次性探测、无定时器；
   * 监听挂在 link 节点上，随元素卸载一并废弃，无需清理；元素被换 mount/
   * 面板断开时经 isConnected/_mountedElement 守卫静默退出。 */
  _checkFullHeightContract(pageEl, elementName) {
    requestAnimationFrame(() => {
      if (!pageEl.isConnected || this._mountedElement !== pageEl) return;
      const links = pageEl.shadowRoot
        ? [...pageEl.shadowRoot.querySelectorAll('link[rel="stylesheet"]')]
        : [];
      const pending = links.filter((l) => !l.sheet);
      const judge = () => {
        if (!pageEl.isConnected || this._mountedElement !== pageEl) return;
        if (getComputedStyle(pageEl).display === "inline") {
          console.warn(
            "[fumiha-hub] 满高嵌入契约失效：<" + elementName +
            "> 计算样式仍为 display:inline，height:100%/overflow-y:auto 对 inline 盒不生效，" +
            "滚动条会退回壳层。请在页面样式声明 :host{display:block}" +
            "（页面接入契约，见 registry.py / README）。"
          );
        }
      };
      if (pending.length) {
        let left = pending.length;
        const done = () => { left -= 1; if (left === 0) judge(); };
        for (const l of pending) {
          l.addEventListener("load", done, { once: true });
          l.addEventListener("error", done, { once: true });
        }
      } else {
        judge();
      }
    });
  }

  _unmount() {
    this._mountedElement = null;
    if (this._pageHost) this._pageHost.replaceChildren();
  }
}

customElements.define("fumiha-hub-panel", FumihaHubPanel);
