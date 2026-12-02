/**
 * Antigravity ACP status dock: shows subscription tier, CLI version,
 * live ACP context window fill, and session token usage below the composer
 * whenever an `antigravity-acp` model is active.
 */
window.__ModuleLoader__.load({
  id: '@ailirag/dsh-antigravity-acp',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const SLOT = 'conversation.composer.dock';
    const ENTRY_ID = 'antigravity-acp-status';
    const ENTRY_ORDER = 3;
    const STYLE_ID = '@ailirag/dsh-antigravity-acp/AntigravityDock.css';
    const LOCALE_NS = 'antigravityAcpStatus';
    const STATUS_ROUTE = '/api/antigravity-acp/status';

    const REFRESH_MS = 60000;
    const MIN_REFRESH_MS = 10000;

    const CSS = [
      '.agyacp_anchor{min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex;align-items:center}',
      '.agyacp_pill{box-sizing:border-box;border-radius:var(--dsw-radius-sm,6px);max-width:100%;color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex;cursor:default}',
      '.agyacp_pill:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4678db);outline-offset:2px}',
      '.agyacp_pill svg{flex:none;width:14px;height:14px}',
      '.agyacp_label{text-overflow:ellipsis;min-width:0;overflow:hidden}',
      '.agyacp_value{color:var(--dsw-alias-label-secondary)}',
      '.agyacp_ringTrack{stroke:var(--dsw-alias-border-l1,#999);opacity:.35}',
      '.agyacp_ringValue{stroke:var(--dsw-alias-brand-primary,#4678db);transform:rotate(-90deg);transform-origin:center}',
      '.agyacp_card{position:fixed;z-index:60;display:none;flex-direction:column;gap:6px;box-sizing:border-box;min-width:250px;max-width:340px;padding:10px 12px;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-base,#fff));border:1px solid var(--dsw-alias-border-l1);box-shadow:0 8px 24px rgba(0,0,0,.16);color:var(--dsw-alias-label-primary);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:1.45;pointer-events:none}',
      '.agyacp_card.open{display:flex}',
      '.agyacp_cardTitle{font-weight:600;white-space:nowrap}',
      '.agyacp_cardRow{display:flex;align-items:center;gap:8px;white-space:nowrap}',
      '.agyacp_cardLabel{color:var(--dsw-alias-label-secondary);min-width:54px;flex:none}',
      '.agyacp_bar{flex:1;height:6px;min-width:72px;border-radius:3px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));overflow:hidden}',
      '.agyacp_barFill{height:100%;border-radius:3px;background:var(--dsw-alias-brand-primary)}',
      '.agyacp_cardPct{min-width:36px;text-align:right;font-variant-numeric:tabular-nums}',
      '.agyacp_cardFoot{color:var(--dsw-alias-label-secondary);font-size:calc(var(--dsh-content-font-size-secondary,13px) - 2px)}',
    ].join('');

    function insertStyles() {
      if (typeof document === 'undefined') return () => {};
      const selector = `style[data-plugin-css="${STYLE_ID}"]`;
      if (document.querySelector(selector) !== null) return () => {};
      const tag = document.createElement('style');
      tag.dataset.plugin = '@ailirag/dsh-antigravity-acp';
      tag.dataset.pluginCss = STYLE_ID;
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => tag.remove();
    }

    let openCardEl;
    let openCardAnchorRect;
    let openCardTimer;
    let cardCursorWatch;

    function closeCard() {
      openCardEl?.remove();
      openCardEl = undefined;
      openCardAnchorRect = undefined;
      if (openCardTimer !== undefined) {
        clearTimeout(openCardTimer);
        openCardTimer = undefined;
      }
      if (cardCursorWatch !== undefined) {
        document.removeEventListener('mousemove', cardCursorWatch);
        cardCursorWatch = undefined;
      }
    }

    function watchCursor(event) {
      if (!openCardEl || !openCardAnchorRect) return;
      const r = openCardAnchorRect;
      const slack = 12;
      const inside =
        event.clientX >= r.left - slack &&
        event.clientX <= r.right + slack &&
        event.clientY >= r.top - slack &&
        event.clientY <= r.bottom + slack;
      if (!inside) closeCard();
    }

    function cardEl(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined) node.textContent = text;
      return node;
    }

    function openCard(anchor, build, keyboard = false) {
      closeCard();
      const card = cardEl('div', 'agyacp_card open');
      build(card);
      document.body.appendChild(card);
      const rect = anchor.getBoundingClientRect();
      card.style.bottom = `${Math.max(8, window.innerHeight - rect.top + 8)}px`;
      const half = card.offsetWidth / 2;
      const center = rect.left + rect.width / 2;
      const left = Math.max(8, Math.min(window.innerWidth - card.offsetWidth - 8, center - half));
      card.style.left = `${left}px`;
      openCardEl = card;
      openCardAnchorRect = rect;
      if (!keyboard) {
        cardCursorWatch = watchCursor;
        document.addEventListener('mousemove', cardCursorWatch, { passive: true });
      }
      openCardTimer = setTimeout(closeCard, 12000);
    }

    function formatTokens(value) {
      const n = Number.isFinite(value) ? value : 0;
      if (n < 1000) return String(n);
      if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}K`;
      return `${(n / 1e6).toFixed(1)}M`;
    }

    function shortTier(name) {
      if (typeof name !== 'string' || !name.trim()) return '';
      return name.replace(/^Google AI\s+/i, '').trim();
    }

    const DICTIONARIES = {
      en: {
        label: 'Antigravity',
        unavailable: 'Unavailable',
        tierRow: 'Plan: {tier}',
        cliRow: 'CLI: v{version}',
        contextLabel: 'Context',
        tokensRow: 'Session: input {input} · cached {cached} · output {output}',
        imagesEnabled: 'Native image input: enabled',
        note: 'Antigravity ACP reports subscription tier and live context/tokens (5h/weekly quota buckets are not exposed by agy ACP).',
        errorDetail: 'Status error: {detail}',
      },
      ru: {
        label: 'Antigravity',
        unavailable: 'Недоступно',
        tierRow: 'Тариф: {tier}',
        cliRow: 'CLI: v{version}',
        contextLabel: 'Контекст',
        tokensRow: 'Сессия: вход {input} · кэш {cached} · выход {output}',
        imagesEnabled: 'Нативный ввод изображений: включён',
        note: 'Antigravity ACP отдаёт тариф подписки и живой контекст/токены (5ч/недельные лимиты в agy ACP не экспонируются).',
        errorDetail: 'Ошибка статуса: {detail}',
      },
      zh: {
        label: 'Antigravity',
        unavailable: '不可用',
        tierRow: '订阅：{tier}',
        cliRow: 'CLI: v{version}',
        contextLabel: '上下文',
        tokensRow: '会话：输入 {input} · 缓存 {cached} · 输出 {output}',
        imagesEnabled: '原生图像输入：已启用',
        note: 'Antigravity ACP 提供订阅等级与实时上下文/Token 统计（agy ACP 未暴露 5 小时/每周配额）。',
        errorDetail: '状态错误：{detail}',
      },
    };
    const LOCALES = ['en', 'ru', 'zh', 'ja', 'es', 'fr', 'de', 'pt'];

    function AntigravityDock({ useProjection, readStatus, t }) {
      const selection = useProjection('modelSelection');
      const usage = useProjection('tokenUsage');
      const [status, setStatus] = React.useState({ state: 'loading' });
      const lastReadAt = React.useRef(0);

      const route = selection?.next ?? selection?.lastUsed ?? undefined;
      const active = route?.provider === 'antigravity-acp';

      const refresh = React.useCallback((force = false) => {
        if (!active) return;
        const now = Date.now();
        if (!force && now - lastReadAt.current < MIN_REFRESH_MS) return;
        lastReadAt.current = now;
        readStatus().then(
          val => setStatus(val),
          () => setStatus({ state: 'unavailable' })
        );
      }, [active, readStatus]);

      React.useEffect(() => {
        if (!active) return undefined;
        let live = true;
        const tick = () => { if (live) refresh(false); };
        tick();
        const timer = setInterval(tick, REFRESH_MS);
        return () => { live = false; clearInterval(timer); };
      }, [active, refresh]);

      React.useEffect(() => {
        if (active) refresh(false);
      }, [active, usage, refresh]);

      if (!active) return null;

      const tierName = shortTier(status?.tier?.name);
      const ctxPct = Number.isFinite(status?.context?.percent) ? Math.round(status.context.percent) : undefined;
      const pillValue = status.state === 'loading'
        ? '…'
        : (tierName || (status.ok ? 'ACP' : t('unavailable')));
      const pillDisplay = ctxPct !== undefined ? `${pillValue} · ${ctxPct}%` : pillValue;

      const showCard = (event) => {
        openCard(event.currentTarget, (card) => {
          card.id = 'agyacp-status-tooltip';
          card.setAttribute('role', 'tooltip');
          const title = status?.tier?.name ? `Antigravity · ${status.tier.name}` : 'Antigravity ACP';
          card.appendChild(cardEl('div', 'agyacp_cardTitle', title));
          if (status?.cliVersion) {
            card.appendChild(cardEl('div', 'agyacp_cardRow', t('cliRow', { version: status.cliVersion })));
          }
          if (status?.context && Number.isFinite(status.context.size) && status.context.size > 0) {
            const row = cardEl('div', 'agyacp_cardRow');
            row.appendChild(cardEl('span', 'agyacp_cardLabel', t('contextLabel')));
            const bar = cardEl('span', 'agyacp_bar');
            const fill = cardEl('span', 'agyacp_barFill');
            fill.style.width = `${Math.max(0, Math.min(100, status.context.percent ?? 0))}%`;
            bar.appendChild(fill);
            row.appendChild(bar);
            row.appendChild(cardEl('span', 'agyacp_cardPct', `${formatTokens(status.context.used)}/${formatTokens(status.context.size)}`));
            card.appendChild(row);
          }
          if (usage) {
            card.appendChild(cardEl('div', 'agyacp_cardRow', t('tokensRow', {
              input: formatTokens(usage.uncachedInputTokens),
              cached: formatTokens(usage.cacheReadTokens),
              output: formatTokens(usage.outputTokens),
            })));
          }
          if (status?.promptCapabilities?.image) {
            card.appendChild(cardEl('div', 'agyacp_cardFoot', t('imagesEnabled')));
          }
          if (status?.reason || status?.error) {
            card.appendChild(cardEl('div', 'agyacp_cardFoot', t('errorDetail', { detail: status.reason || status.error })));
          }
          card.appendChild(cardEl('div', 'agyacp_cardFoot', t('note')));
        }, event.type === 'focus');
      };

      const ringPct = ctxPct !== undefined ? Math.max(0, Math.min(100, ctxPct)) : (status?.ok ? 100 : 0);

      return h('span', { className: 'agyacp_anchor', 'data-composer-stat': ENTRY_ID },
        h('span', {
          className: 'agyacp_pill',
          tabIndex: 0,
          role: 'img',
          'aria-label': `${t('label')} ${pillDisplay}`,
          'aria-describedby': 'agyacp-status-tooltip',
          onMouseEnter: showCard,
          onMouseLeave: (event) => { if (document.activeElement !== event.currentTarget) closeCard(); },
          onFocus: showCard,
          onBlur: closeCard,
          onKeyDown: (event) => { if (event.key === 'Escape') closeCard(); },
        },
        h('svg', { viewBox: '0 0 16 16', 'aria-hidden': true },
          h('circle', { className: 'agyacp_ringTrack', cx: 8, cy: 8, r: 6, fill: 'none', strokeWidth: 2 }),
          h('circle', {
            className: 'agyacp_ringValue',
            cx: 8, cy: 8, r: 6, fill: 'none', strokeWidth: 2,
            pathLength: 100, strokeDasharray: `${ringPct} 100`,
          })
        ),
        h('span', { className: 'agyacp_label' }, t('label')),
        h('span', { className: 'agyacp_value' }, pillDisplay)
        )
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dictionaries = {};
        for (const loc of LOCALES) dictionaries[loc] = DICTIONARIES[loc] ?? DICTIONARIES.en;
        ctx.effect(() => ctx.locale.register(LOCALE_NS, dictionaries), 'antigravity acp: dictionaries');
        ctx.effect(() => insertStyles(), 'antigravity acp: styles');

        const readStatus = async () => {
          try {
            const response = await fetch(STATUS_ROUTE, { headers: { accept: 'application/json' } });
            if (!response.ok) return { state: 'unavailable', ok: false };
            const body = await response.json();
            return { state: 'ready', ...body };
          } catch {
            return { state: 'unavailable', ok: false };
          }
        };

        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            {
              name: SLOT,
              id: ENTRY_ID,
              order: ENTRY_ORDER,
              locale: LOCALE_NS,
              inject: () => ({ readStatus }),
            },
            AntigravityDock
          )
        );
      },
    };
  },
});
