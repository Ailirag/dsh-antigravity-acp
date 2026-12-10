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
    let openCardOwner;
    let openCardOnClose;

    function closeCard(owner) {
      if (owner !== undefined && openCardOwner !== owner) return;
      openCardEl?.remove();
      openCardEl = undefined;
      openCardAnchorRect = undefined;
      openCardOwner = undefined;
      const onClose = openCardOnClose;
      openCardOnClose = undefined;
      if (openCardTimer !== undefined) {
        clearTimeout(openCardTimer);
        openCardTimer = undefined;
      }
      if (cardCursorWatch !== undefined) {
        document.removeEventListener('mousemove', cardCursorWatch);
        cardCursorWatch = undefined;
      }
      if (typeof onClose === 'function') {
        try { onClose(); } catch {}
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

    function openCard(anchor, build, { keyboard = false, owner, onClose } = {}) {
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
      openCardOwner = owner;
      openCardOnClose = onClose;
      if (!keyboard) {
        cardCursorWatch = watchCursor;
        document.addEventListener('mousemove', cardCursorWatch, { passive: true });
      }
      openCardTimer = setTimeout(() => closeCard(owner), 12000);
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

    function AntigravityDock({ sessionId, useProjection, readStatus, t }) {
      const selection = useProjection('modelSelection');
      const usage = useProjection('tokenUsage');
      const sessionMeta = useProjection('sessionMeta');
      const sessionProj = useProjection('session');
      const sid =
        (typeof sessionId === 'string' && sessionId) ||
        (typeof sessionMeta?.id === 'string' && sessionMeta.id) ||
        (typeof sessionProj?.id === 'string' && sessionProj.id) ||
        undefined;

      const tooltipId = typeof React.useId === 'function' ? React.useId() : 'agyacp-status-tooltip';
      const [status, setStatus] = React.useState({ state: 'loading' });
      const [cardOpen, setCardOpen] = React.useState(false);

      const mountedRef = React.useRef(true);
      const lastReadAtRef = React.useRef(0);
      const inFlightRef = React.useRef(null);
      const trailingTimerRef = React.useRef(null);
      const activeSidRef = React.useRef(sid);
      activeSidRef.current = sid;
      const prevUsageRef = React.useRef(usage);

      const route = selection?.next ?? selection?.lastUsed ?? undefined;
      const active = route?.provider === 'antigravity-acp';
      const activeRef = React.useRef(active);
      activeRef.current = active;

      const cancelPending = React.useCallback(() => {
        if (inFlightRef.current) {
          inFlightRef.current.abort();
          inFlightRef.current = null;
        }
        if (trailingTimerRef.current !== null) {
          clearTimeout(trailingTimerRef.current);
          trailingTimerRef.current = null;
        }
      }, []);

      const executeRead = React.useCallback((targetSid) => {
        if (!mountedRef.current || !activeRef.current) return;
        cancelPending();
        const controller = new AbortController();
        inFlightRef.current = controller;
        lastReadAtRef.current = Date.now();
        readStatus(targetSid, controller.signal).then(
          val => {
            if (controller.signal.aborted || !mountedRef.current || activeSidRef.current !== targetSid) return;
            if (inFlightRef.current === controller) inFlightRef.current = null;
            if (val !== null && val !== undefined) setStatus(val);
          },
          () => {
            if (controller.signal.aborted || !mountedRef.current || activeSidRef.current !== targetSid) return;
            if (inFlightRef.current === controller) inFlightRef.current = null;
            setStatus({ state: 'unavailable', ok: false });
          }
        );
      }, [cancelPending, readStatus]);

      const scheduleRefresh = React.useCallback((force = false) => {
        if (!activeRef.current || !mountedRef.current) return;
        const now = Date.now();
        const elapsed = now - lastReadAtRef.current;
        if (force || elapsed >= MIN_REFRESH_MS) {
          executeRead(activeSidRef.current);
          return;
        }
        if (trailingTimerRef.current === null) {
          const waitMs = Math.max(50, MIN_REFRESH_MS - elapsed);
          trailingTimerRef.current = setTimeout(() => {
            trailingTimerRef.current = null;
            if (mountedRef.current && activeRef.current) {
              executeRead(activeSidRef.current);
            }
          }, waitMs);
        }
      }, [executeRead]);

      React.useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
          cancelPending();
          closeCard(tooltipId);
        };
      }, [cancelPending, tooltipId]);

      React.useEffect(() => {
        if (!active) {
          cancelPending();
          closeCard(tooltipId);
          return undefined;
        }
        cancelPending();
        lastReadAtRef.current = 0;
        scheduleRefresh(true);
        const timer = setInterval(() => {
          scheduleRefresh(false);
        }, REFRESH_MS);
        return () => {
          clearInterval(timer);
          cancelPending();
        };
      }, [active, sid, cancelPending, scheduleRefresh, tooltipId]);

      React.useEffect(() => {
        if (prevUsageRef.current === usage) return;
        prevUsageRef.current = usage;
        if (active) {
          scheduleRefresh(false);
        }
      }, [active, usage, scheduleRefresh]);

      if (!active) return null;

      const tierName = shortTier(status?.tier?.name);
      const ctxPct = Number.isFinite(status?.context?.percent) ? Math.round(status.context.percent) : undefined;
      const pillValue = status.state === 'loading'
        ? '…'
        : (tierName || (status.ok ? 'ACP' : t('unavailable')));
      const pillDisplay = ctxPct !== undefined ? `${pillValue} · ${ctxPct}%` : pillValue;

      const showCard = (event) => {
        openCard(event.currentTarget, (card) => {
          card.id = tooltipId;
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
        }, {
          keyboard: event.type === 'focus',
          owner: tooltipId,
          onClose: () => { if (mountedRef.current) setCardOpen(false); },
        });
        setCardOpen(true);
      };

      const ringPct = ctxPct !== undefined ? Math.max(0, Math.min(100, ctxPct)) : (status?.ok ? 100 : 0);

      return h('span', { className: 'agyacp_anchor', 'data-composer-stat': ENTRY_ID },
        h('span', {
          className: 'agyacp_pill',
          tabIndex: 0,
          role: 'img',
          'aria-label': `${t('label')} ${pillDisplay}`,
          ...(cardOpen ? { 'aria-describedby': tooltipId } : {}),
          onMouseEnter: showCard,
          onMouseLeave: (event) => { if (document.activeElement !== event.currentTarget) closeCard(tooltipId); },
          onFocus: showCard,
          onBlur: () => closeCard(tooltipId),
          onKeyDown: (event) => { if (event.key === 'Escape') closeCard(tooltipId); },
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

        const readStatus = async (sessionId, signal) => {
          const url = typeof sessionId === 'string' && sessionId
            ? `${STATUS_ROUTE}?sessionId=${encodeURIComponent(sessionId)}`
            : STATUS_ROUTE;
          try {
            const response = await fetch(url, {
              headers: { accept: 'application/json' },
              signal,
            });
            if (!response.ok) return { state: 'unavailable', ok: false };
            const body = await response.json();
            return { state: 'ready', ...body };
          } catch (err) {
            if (signal?.aborted || err?.name === 'AbortError') return null;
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
