/**
 * Client half: the 终端漫游 panel.
 *
 * The page has three jobs, matching the three tabs: choose which shared
 * workspaces this terminal syncs, compare this terminal with the others, and
 * configure the WebDAV endpoint. All data and mutations go through the Host
 * routes, so the panel contains no sync logic of its own.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-roam',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const API = '/api/dsh-roam'
    const SECTION_ID = 'workspace-roam'
    const MENU_LABEL = '终端漫游'
    const PANEL_TITLE = '终端漫游'
    const VIEWS = [
      { key: 'workspaces', label: '共享工作区' },
      { key: 'fleet', label: '终端与环境' },
      { key: 'connection', label: '连接配置' },
    ]

    const MODE_LABEL = {
      off: '关闭',
      push: '上传',
      pull: '下载',
      'two-way': '双向',
    }

    /** Resolve an app path against the document base, the way shipped plugins do. */
    function resolveUrl(path) {
      if (typeof document === 'undefined') return path
      const base = document.baseURI
      if (typeof base !== 'string' || base === '') return path
      try {
        const url = new URL(base)
        if (!url.pathname.endsWith('/')) url.pathname += '/'
        return new URL(path.replace(/^\//, ''), url.href).href
      } catch {
        return path
      }
    }

    /**
     * Fetch JSON from one of our routes.
     *
     * Tries the mount-aware URL first and falls back to the root-relative one.
     * A 404 is the only status that retries: it means the route was not reached.
     */
    async function request(path, init) {
      const candidates = [resolveUrl(path), path]
      let last = null
      for (const url of candidates) {
        let response
        try {
          response = await fetch(url, init)
        } catch (error) {
          last = new Error(`无法连接 ${url}：${error.message}`)
          // A failed mutation may already have reached Host. Never replay it.
          if (init?.method && init.method !== 'GET' && init.method !== 'HEAD') throw last
          continue
        }
        const body = await response.json().catch(() => null)
        if (response.status === 404 && url !== candidates[candidates.length - 1]) {
          last = new Error(`HTTP 404（${url}）`)
          continue
        }
        if (!response.ok || (body && body.ok === false)) {
          throw new Error((body && (body.error || body.text)) || `HTTP ${response.status}（${url}）`)
        }
        return body
      }
      throw last ?? new Error('请求失败')
    }

    function post(path, payload) {
      return request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
    }

    function formatBytes(bytes) {
      const value = Number(bytes) || 0
      if (value <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let size = value
      let index = 0
      while (size >= 1024 && index < units.length - 1) {
        size /= 1024
        index += 1
      }
      return `${size.toFixed(size >= 10 || index === 0 ? 0 : 1)} ${units[index]}`
    }

    function formatTime(value) {
      if (!value) return '—'
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString()
    }

    function shortId(value, length = 10) {
      const text = String(value ?? '')
      return text.length <= length ? text : `${text.slice(0, length)}…`
    }

    /** Initial selections keyed by workspace id, from a catalogue payload. */
    function selectionsFrom(catalogue) {
      const out = {}
      for (const row of catalogue?.workspaces ?? []) out[row.id] = row.selection
      for (const row of catalogue?.localOnly ?? []) out[row.id] = row.selection
      return out
    }

    const css = {
      page: { display: 'flex', flexDirection: 'column', gap: '14px', color: 'var(--dsw-alias-label-primary)' },
      panelHead: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '16px' },
      panelTitle: { margin: 0, fontSize: '18px', fontWeight: 600, letterSpacing: '0.2px' },
      sub: { margin: '4px 0 0', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      tabs: {
        display: 'inline-flex', alignItems: 'center', gap: '4px', alignSelf: 'flex-start',
        padding: '4px', borderRadius: '10px',
        background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)',
      },
      tab: {
        font: 'inherit', fontSize: '13px', padding: '6px 14px', cursor: 'pointer',
        background: 'transparent', border: 'none', outline: 'none',
        borderRadius: '7px', color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap', lineHeight: 1.4,
      },
      tabActive: {
        background: 'var(--dsw-alias-bg-base)', color: 'var(--dsw-alias-label-primary)',
        fontWeight: 600, boxShadow: '0 1px 2px rgba(0,0,0,0.08)',
      },
      viewBody: { display: 'flex', flexDirection: 'column', gap: '12px' },
      card: {
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-1)', padding: '16px',
      },
      headRow: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
      headText: { minWidth: 0, flex: '1 1 auto' },
      title: { margin: 0, fontSize: '15px', fontWeight: 600 },
      actions: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' },
      button: {
        font: 'inherit', fontSize: '12px', padding: '6px 12px', borderRadius: '7px', cursor: 'pointer',
        whiteSpace: 'nowrap', flex: '0 0 auto',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-primary)',
      },
      primary: { borderColor: 'var(--dsw-alias-brand-primary)', color: 'var(--dsw-alias-brand-primary)' },
      danger: { borderColor: 'var(--dsw-alias-state-error-primary)', color: 'var(--dsw-alias-state-error-primary)' },
      small: { fontSize: '11px', padding: '4px 10px' },
      metaGrid: {
        display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
        gap: '10px 20px', marginTop: '12px', fontSize: '12px',
      },
      metaItem: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 },
      metaLabel: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      mono: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px',
        wordBreak: 'break-all',
      },
      statGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))', gap: '10px', marginTop: '12px' },
      stat: { padding: '10px 12px', borderRadius: '9px', background: 'var(--dsw-alias-bg-layer-2)' },
      statBig: { fontSize: '22px', fontWeight: 600, lineHeight: 1.15 },
      statLabel: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      list: { display: 'flex', flexDirection: 'column', gap: '10px', marginTop: '12px' },
      row: {
        display: 'flex', flexDirection: 'column', gap: '10px',
        border: '1px solid var(--dsw-alias-border-l1)', borderRadius: '11px',
        background: 'var(--dsw-alias-bg-base)', padding: '14px 16px',
      },
      rowHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' },
      rowTitleWrap: { display: 'flex', alignItems: 'baseline', gap: '8px', minWidth: 0, flexWrap: 'wrap' },
      rowTitle: { fontSize: '14px', fontWeight: 600 },
      rowId: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11px',
        color: 'var(--dsw-alias-label-secondary)',
      },
      tags: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' },
      tag: {
        fontSize: '11px', padding: '2px 8px', borderRadius: '999px',
        border: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
      },
      rowMeta: {
        display: 'flex', gap: '6px 18px', flexWrap: 'wrap', fontSize: '12px',
        color: 'var(--dsw-alias-label-secondary)', alignItems: 'center',
      },
      rowPath: {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '11.5px',
        color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all',
      },
      controls: {
        display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center',
        paddingTop: '10px', borderTop: '1px solid var(--dsw-alias-border-l1)',
      },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
      label: { fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      input: {
        font: 'inherit', fontSize: '13px', padding: '6px 8px', borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)', width: '100%', boxSizing: 'border-box',
      },
      select: {
        font: 'inherit', fontSize: '12px', padding: '4px 6px', borderRadius: '5px',
        border: '1px solid var(--dsw-alias-border-l2)', background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
      },
      check: { display: 'flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' },
      grid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px', marginTop: '12px' },
      note: { margin: '10px 0 0', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.55 },
      warnNote: { margin: '10px 0 0', fontSize: '12px', color: 'var(--dsw-alias-state-warn-primary)', lineHeight: 1.55 },
      errorNote: { margin: '10px 0 0', fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)', lineHeight: 1.55 },
      pre: {
        margin: '0', padding: '12px', borderRadius: '9px', whiteSpace: 'pre-wrap',
        background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l1)',
        fontSize: '12px', lineHeight: 1.55, maxHeight: '320px', overflow: 'auto',
      },
      notice: {
        padding: '12px 14px', borderRadius: '9px', fontSize: '12px', lineHeight: 1.55,
        border: '1px solid var(--dsw-alias-border-l1)', background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      empty: { padding: '18px 4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      panelScroll: { height: '100%', overflow: 'auto', background: 'var(--dsw-alias-bg-base)' },
      panelInner: { maxWidth: '1040px', margin: '0 auto', padding: '24px 24px 40px' },
      chips: { display: 'flex', gap: '4px', flexWrap: 'wrap' },
      compareBlock: { marginTop: '10px', display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px' },
      compareLine: { color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 },
      inlineConfirm: {
        display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap',
        padding: '10px 12px', borderRadius: '8px', background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-state-warn-primary)', fontSize: '12px',
      },
    }

    const TONE = {
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
      bad: 'var(--dsw-alias-state-error-primary)',
      idle: 'var(--dsw-alias-state-idle-primary)',
      brand: 'var(--dsw-alias-brand-primary)',
    }

    function Switch(props) {
      const on = props.checked === true
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': on ? 'true' : 'false',
        'aria-label': props.label,
        title: props.label,
        disabled: props.disabled === true,
        onClick: () => props.onChange(!on),
        style: {
          flex: '0 0 auto', width: '32px', height: '18px', borderRadius: '999px', padding: '2px',
          cursor: props.disabled === true ? 'not-allowed' : 'pointer',
          opacity: props.disabled === true ? 0.5 : 1,
          border: '1px solid var(--dsw-alias-border-l2)',
          background: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
          display: 'flex', alignItems: 'center',
          justifyContent: on ? 'flex-end' : 'flex-start',
          transition: 'background 120ms ease',
        },
      }, h('span', {
        style: {
          width: '12px', height: '12px', borderRadius: '50%',
          background: 'var(--dsw-alias-bg-base)', display: 'block',
        },
      }))
    }

    function Tag({ tone, children, title }) {
      return h('span', { style: { ...css.tag, color: TONE[tone] || undefined }, title }, children)
    }

    function Field({ label, hint, children }) {
      return h('label', { style: css.field },
        h('span', { style: css.label }, label),
        children,
        hint ? h('span', { style: { ...css.label, opacity: 0.85 } }, hint) : null)
    }

    function Stat({ value, label }) {
      return h('div', { style: css.stat },
        h('div', { style: css.statBig }, value),
        h('div', { style: css.statLabel }, label))
    }

    /** One shared workspace row with its direction and content choices. */
    function WorkspaceRow(props) {
      const { row, selection, busy, dirty, onSelection, onSync, onUnlink } = props
      const remoteOnly = row.localState === 'remote-only'
      const mode = selection.mode
      const options = remoteOnly
        ? ['off', 'pull', 'two-way']
        : ['off', 'push', 'pull', 'two-way']
      return h('div', { style: css.row },
        h('div', { style: css.rowHead },
          h('div', { style: css.rowTitleWrap },
            h('span', { style: css.rowTitle }, row.title),
            h('span', { style: css.rowId }, shortId(row.id)),
            h(Tag, { tone: remoteOnly ? 'idle' : 'ok' }, remoteOnly ? '仅远端' : '本机已有'),
            mode !== 'off' ? h(Tag, { tone: 'brand' }, `已选择·${MODE_LABEL[mode]}`) : null,
            dirty ? h(Tag, { tone: 'warn' }, '未保存') : null),
          h('div', { style: css.actions },
            h('button', {
              type: 'button', style: css.button, disabled: busy !== '' || mode === 'off',
              onClick: onSync,
              title: mode === 'off' ? '先给这个工作区选一个同步方向' : '按当前选择处理这一个工作区',
            }, busy === `sync:${row.id}` ? '同步中…' : mode === 'off' ? '未选择' : '同步此工作区'),
            row.localId
              ? h('button', {
                type: 'button', style: { ...css.button, ...css.danger }, disabled: busy !== '',
                onClick: onUnlink, title: '移除本机关联与选择；不会删除文件',
              }, '取消关联')
              : null)),
        h('div', { style: css.rowMeta },
          h('span', null, `来源：${row.origin?.machineName || '未知终端'}`),
          h('span', null, `${row.files} 个文件 / ${formatBytes(row.bytes)}`),
          h('span', null, `${row.sessions} 个会话`),
          h('span', null, `远端更新：${formatTime(row.updatedAt)}`),
          row.localPath ? h('span', { style: css.rowPath }, `本地：${row.localPath}`) : null),
        h('div', { style: css.controls },
          h('span', { style: css.label }, '同步方向'),
          h('select', {
            style: css.select,
            value: mode,
            'aria-label': `${row.title} 的同步方向`,
            disabled: busy !== '',
            onChange: event => onSelection({ mode: event.target.value }),
          }, options.map(value => h('option', { key: value, value }, MODE_LABEL[value]))),
          h('label', { style: { ...css.check, opacity: mode === 'off' ? 0.5 : 1 } },
            h('input', {
              type: 'checkbox', checked: selection.files !== false, disabled: mode === 'off' || busy !== '',
              onChange: event => onSelection({ files: event.target.checked }),
            }), '项目文件'),
          h('label', { style: { ...css.check, opacity: mode === 'off' ? 0.5 : 1 } },
            h('input', {
              type: 'checkbox', checked: selection.sessions !== false, disabled: mode === 'off' || busy !== '',
              onChange: event => onSelection({ sessions: event.target.checked }),
            }), '会话历史'),
          h('span', { style: { ...css.label, marginLeft: 'auto' } },
            mode === 'off' ? '不参与同步' : `按「${MODE_LABEL[mode]}」执行`)))
    }

    /** A local workspace that is not on the remote yet. */
    function LocalRow({ row, selection, busy, onShare }) {
      return h('div', { style: css.row },
        h('div', { style: css.rowHead },
          h('div', { style: css.rowTitleWrap },
            h('span', { style: css.rowTitle }, row.title),
            h(Tag, { tone: 'idle' }, '仅本机'),
            selection.mode !== 'off' ? h(Tag, { tone: 'brand' }, `已选择·${MODE_LABEL[selection.mode]}`) : null),
          h('div', { style: css.actions },
            h('button', {
              type: 'button', style: { ...css.button, ...css.primary }, disabled: busy !== '',
              onClick: onShare, title: '把本机工作区的文件、会话和登记信息发布到远端',
            }, busy === `share:${row.id}` ? '共享中…' : '共享到远端'))),
        h('div', { style: css.rowMeta },
          h('span', null, `${row.sessions} 个会话`),
          h('span', null, `本机更新：${formatTime(row.updatedAt)}`),
          h('span', { style: css.rowPath }, row.path)))
    }

    function ConnectionForm(props) {
      const { draft, busy, hasPassword, excludeText, onExcludeChange, onChange, onSave, onProbe } = props
      const bind = key => ({
        value: draft[key] ?? '',
        onChange: event => onChange(key, event.target.value),
        style: css.input,
      })
      return h('section', { style: css.card },
        h('div', { style: css.headRow },
          h('div', { style: css.headText },
            h('h2', { style: css.title }, 'WebDAV 连接'),
            h('p', { style: css.sub }, '账号密码只保存在本机 profile 配置里；所有终端共享这一组凭据。')),
          h('div', { style: css.actions },
            h('button', {
              type: 'button', style: css.button, disabled: busy !== '',
              onClick: onProbe,
            }, busy === 'probe' ? '测试中…' : '测试连接'),
            h('button', {
              type: 'button', style: { ...css.button, ...css.primary }, disabled: busy !== '',
              onClick: onSave,
            }, busy === 'save' ? '保存中…' : '保存连接'))),
        h('div', { style: css.grid },
          h(Field, { label: 'WebDAV 地址' },
            h('input', { ...bind('url'), placeholder: 'https://nas.example.com/dav/dsh-roam' })),
          h(Field, { label: '用户名' },
            h('input', { ...bind('username'), autoComplete: 'off' })),
          h(Field, { label: hasPassword ? '密码（留空不修改）' : '密码' },
            h('input', { ...bind('password'), type: 'password', placeholder: '••••••' })),
          h(Field, { label: '远端目录', hint: '相对 WebDAV 根目录，默认 dsh-roam。' },
            h('input', bind('remoteDir'))),
          h(Field, { label: '设备名称', hint: '纯英文；留空则从主机名生成。' },
            h('input', { ...bind('machineName'), placeholder: 'macbook-office' })),
          h(Field, { label: '本地下载根目录', hint: '从其他终端下载工作区时使用；留空则用 DSH-Workspaces。' },
            h('input', { ...bind('workspaceRoot'), placeholder: '~/DSH-Workspaces' })),
          h(Field, { label: '单文件上限 (MB)' },
            h('input', { ...bind('maxFileMB'), inputMode: 'numeric' })),
          h(Field, { label: '工作区总量上限 (MB)' },
            h('input', { ...bind('maxTotalMB'), inputMode: 'numeric' })),
          h(Field, { label: '单会话上限 (MB)' },
            h('input', { ...bind('maxSessionMB'), inputMode: 'numeric' }))),
        h('label', { style: { ...css.field, marginTop: '12px' } },
          h('span', { style: css.label }, '额外的忽略规则'),
          h('textarea', {
            value: excludeText,
            onChange: event => onExcludeChange(event.target.value),
            rows: 5,
            placeholder: '每行一条，例如：\n*.log\nsecrets/\n*.tmp',
            style: { ...css.input, minHeight: '90px', resize: 'vertical', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '12px' },
          }),
          h('span', { style: { ...css.label, opacity: 0.85 } },
            '内置忽略：.git、node_modules、dist、build、.venv、__pycache__、target 等；内置规则始终生效。')),
        h('p', { style: css.note },
          '地址为 http:// 时，密码和内容在链路上都是明文。建议用 https 或可信内网。'),
        h('p', { style: css.warnNote },
          '终端与环境清单是只读快照：插件版本差异只用来提示，不会自动安装或覆盖本机插件。'))
    }

    function Panel() {
      const [view, setView] = useState('workspaces')
      const [overview, setOverview] = useState(null)
      const [catalogue, setCatalogue] = useState(null)
      const [fleet, setFleet] = useState(null)
      const [draft, setDraft] = useState({})
      const [conn, setConn] = useState(null)
      const [excludeText, setExcludeText] = useState('')
      const [busy, setBusy] = useState('')
      const [message, setMessage] = useState(null)
      const [reportText, setReportText] = useState('')
      const [confirmUnlink, setConfirmUnlink] = useState(null)
      const mounted = useRef(true)

      useEffect(() => () => { mounted.current = false }, [])

      const loadOverview = useCallback(async () => {
        const next = await request(`${API}/overview`)
        if (!mounted.current) return null
        setOverview(next)
        setConn({
          url: next.connection.url,
          username: next.connection.username,
          password: '',
          remoteDir: next.connection.remoteDir,
          machineName: next.connection.machineName,
          workspaceRoot: next.connection.workspaceRoot,
          maxFileMB: String(next.defaults.maxFileMB),
          maxTotalMB: String(next.defaults.maxTotalMB),
          maxSessionMB: String(next.defaults.maxSessionMB),
          dryRun: false,
        })
        setExcludeText((next.defaults.exclude ?? []).join('\n'))
        return next
      }, [])

      const loadWorkspaces = useCallback(async (fresh, silent = false) => {
        if (!silent) setBusy('workspaces')
        try {
          const next = await request(`${API}/workspaces${fresh ? '?fresh=1' : ''}`)
          if (!mounted.current) return null
          setCatalogue(next)
          setDraft(selectionsFrom(next))
          return next
        } catch (error) {
          if (!silent && mounted.current) {
            setMessage({ tone: 'bad', text: `读取共享工作区失败：${error.message}` })
          }
          return null
        } finally {
          if (!silent && mounted.current) setBusy('')
        }
      }, [])

      const loadFleet = useCallback(async (fresh, silent = false) => {
        if (!silent) setBusy('fleet')
        try {
          const next = await request(`${API}/fleet${fresh ? '?fresh=1' : ''}`)
          if (!mounted.current) return null
          setFleet(next)
          return next
        } catch (error) {
          if (!silent && mounted.current) {
            setMessage({ tone: 'bad', text: `读取终端信息失败：${error.message}` })
          }
          return null
        } finally {
          if (!silent && mounted.current) setBusy('')
        }
      }, [])

      useEffect(() => {
        let cancelled = false
        const bootstrap = async () => {
          try {
            const next = await loadOverview()
            if (cancelled || next === null) return
            if (next.configured) await loadWorkspaces(false, true)
          } catch (error) {
            if (!cancelled) setMessage({ tone: 'bad', text: `读取配置失败：${error.message}` })
          }
        }
        bootstrap()
        return () => { cancelled = true }
      }, [loadOverview, loadWorkspaces])

      const goto = useCallback(key => {
        setConfirmUnlink(null)
        setView(key)
        if (key === 'fleet' && fleet === null) loadFleet(false)
      }, [fleet, loadFleet])

      const updateSelection = useCallback((id, patch) => {
        setDraft(current => ({
          ...current,
          [id]: { mode: 'off', files: true, sessions: true, ...(current[id] ?? {}), ...patch },
        }))
      }, [])

      /** Ids whose draft differs from what the server has. */
      const dirtyIds = useCallback(() => {
        if (catalogue === null) return []
        const rows = [...(catalogue.workspaces ?? []), ...(catalogue.localOnly ?? [])]
        const changed = []
        for (const row of rows) {
          const current = draft[row.id]
          if (current === undefined) continue
          if (JSON.stringify(current) !== JSON.stringify(row.selection)) changed.push(row.id)
        }
        return changed
      }, [catalogue, draft])

      const saveSelections = useCallback(async () => {
        const changed = dirtyIds()
        if (changed.length === 0) return true
        const selections = {}
        for (const id of changed) selections[id] = draft[id]
        try {
          await post(`${API}/selections`, { selections })
          // Reflect the saved values without another remote listing.
          setCatalogue(current => {
            if (current === null) return current
            const patch = row => selections[row.id] === undefined
              ? row
              : { ...row, selection: selections[row.id] }
            return {
              ...current,
              workspaces: (current.workspaces ?? []).map(patch),
              localOnly: (current.localOnly ?? []).map(patch),
            }
          })
          return true
        } catch (error) {
          setMessage({ tone: 'bad', text: `保存选择失败：${error.message}` })
          return false
        }
      }, [dirtyIds, draft])

      const syncIds = useCallback(async (ids, label, dryRun = false) => {
        setBusy(label)
        setMessage(null)
        setReportText('')
        try {
          const saved = await saveSelections()
          if (!saved) return
          const result = await post(`${API}/sync`, { ids, dryRun })
          if (!mounted.current) return
          setReportText(result.text || '完成。')
          setMessage({ tone: result.ok ? 'ok' : 'bad', text: result.ok ? '同步完成。' : (result.error || '同步失败。') })
        } catch (error) {
          if (!mounted.current) return
          setMessage({ tone: 'bad', text: `同步失败：${error.message}` })
        } finally {
          if (mounted.current) {
            setBusy('')
            await loadWorkspaces(true, true)
            if (view === 'fleet') await loadFleet(true, true)
          }
        }
      }, [saveSelections, loadWorkspaces, loadFleet, view])

      const syncSelected = useCallback(() => {
        const ids = Object.entries(draft)
          .filter(([, value]) => value.mode !== 'off')
          .map(([id]) => id)
        if (ids.length === 0) {
          setMessage({ tone: 'warn', text: '还没有选择任何工作区。' })
          return
        }
        syncIds(ids, 'sync')
      }, [draft, syncIds])

      const syncOne = useCallback(rowId => syncIds([rowId], `sync:${rowId}`), [syncIds])

      const shareLocal = useCallback(async row => {
        setBusy(`share:${row.id}`)
        setMessage(null)
        setReportText('')
        try {
          await post(`${API}/selections`, {
            selections: { [row.id]: { mode: 'push', files: true, sessions: true } },
          })
          const result = await post(`${API}/sync`, { ids: [row.id] })
          if (!mounted.current) return
          setReportText(result.text || '完成。')
          setMessage({ tone: result.ok ? 'ok' : 'bad', text: result.ok ? '已共享到远端。' : (result.error || '共享失败。') })
          await loadWorkspaces(true, true)
        } catch (error) {
          if (!mounted.current) return
          setMessage({ tone: 'bad', text: `共享失败：${error.message}` })
        } finally {
          if (mounted.current) setBusy('')
        }
      }, [loadWorkspaces])

      const doUnlink = useCallback(async row => {
        setBusy(`unlink:${row.id}`)
        setMessage(null)
        try {
          const result = await post(`${API}/unlink`, { id: row.id, localId: row.localId })
          if (!mounted.current) return
          setConfirmUnlink(null)
          setMessage({
            tone: 'ok',
            text: result.removedRegistration
              ? '已取消关联，并移除漫游创建的本机工作区登记（文件保留）。'
              : '已取消关联；本机文件与工作区登记保持不变。',
          })
          await loadWorkspaces(true, true)
        } catch (error) {
          if (!mounted.current) return
          setMessage({ tone: 'bad', text: `取消关联失败：${error.message}` })
        } finally {
          if (mounted.current) setBusy('')
        }
      }, [loadWorkspaces])

      const publish = useCallback(async () => {
        setBusy('publish')
        setMessage(null)
        try {
          const result = await post(`${API}/publish`, {})
          if (!mounted.current) return
          setMessage({ tone: 'ok', text: result.text || '终端信息已发布。' })
          await loadFleet(true, true)
          await loadWorkspaces(true, true)
        } catch (error) {
          if (!mounted.current) return
          setMessage({ tone: 'bad', text: `发布失败：${error.message}` })
        } finally {
          if (mounted.current) setBusy('')
        }
      }, [loadFleet, loadWorkspaces])

      const probe = useCallback(async () => {
        setBusy('probe')
        setMessage(null)
        try {
          const result = await post(`${API}/probe`, {
            url: conn.url, username: conn.username, password: conn.password,
          })
          if (!mounted.current) return
          setMessage({
            tone: result.insecure ? 'warn' : 'ok',
            text: `${result.text}${result.insecure ? '（http 明文链路）' : ''}`,
          })
        } catch (error) {
          if (!mounted.current) return
          setMessage({ tone: 'bad', text: `连接测试失败：${error.message}` })
        } finally {
          if (mounted.current) setBusy('')
        }
      }, [conn])

      const saveConnection = useCallback(async () => {
        setBusy('save')
        setMessage(null)
        try {
          const settings = {
            url: conn.url,
            username: conn.username,
            password: conn.password,
            remoteDir: conn.remoteDir,
            machineName: conn.machineName,
            workspaceRoot: conn.workspaceRoot,
            maxFileMB: conn.maxFileMB,
            maxTotalMB: conn.maxTotalMB,
            maxSessionMB: conn.maxSessionMB,
            dryRun: conn.dryRun === true,
          }
          if (settings.password === '') delete settings.password
          await post(`${API}/settings`, {
            settings,
            exclude: excludeText.split('\n').map(line => line.trim()).filter(line => line !== ''),
          })
          if (!mounted.current) return
          setConn(current => current === null ? current : { ...current, password: '' })
          setMessage({ tone: 'ok', text: '连接设置已保存。' })
          const next = await loadOverview()
          if (next?.configured) await loadWorkspaces(true, true)
        } catch (error) {
          if (!mounted.current) return
          setMessage({ tone: 'bad', text: `保存失败：${error.message}` })
        } finally {
          if (mounted.current) setBusy('')
        }
      }, [conn, excludeText, loadOverview, loadWorkspaces])

      const header = h('header', { style: css.panelHead },
        h('div', { style: css.headText },
          h('h1', { style: css.panelTitle }, PANEL_TITLE),
          h('p', { style: css.sub },
            '用一组 WebDAV 账号，把工作区、会话历史和插件/环境清单带到不同终端；只同步你选中的工作区。')))

      const nav = h('nav', { style: css.tabs, role: 'tablist' },
        VIEWS.map(entry => h('button', {
          key: entry.key,
          type: 'button',
          role: 'tab',
          'aria-selected': view === entry.key ? 'true' : 'false',
          disabled: busy.startsWith('sync:'),
          onClick: () => goto(entry.key),
          style: { ...css.tab, ...(view === entry.key ? css.tabActive : {}) },
        }, entry.label)))

      const configured = overview?.configured === true || catalogue?.configured === true
      const rows = catalogue?.workspaces ?? []
      const localRows = catalogue?.localOnly ?? []
      const dirty = dirtyIds().length > 0

      const connectionCard = h('section', { style: css.card },
        h('div', { style: css.headRow },
          h('div', { style: css.headText },
            h('h2', { style: css.title }, '连接与状态'),
            h('p', { style: css.sub }, configured
              ? `远端根：${catalogue?.root ?? overview?.connection.remoteDir ?? '—'}｜本机终端：${catalogue?.connection.machineName ?? overview?.connection.machineName ?? '—'}`
              : '尚未配置 WebDAV 地址。到「连接配置」填写后即可列出共享工作区。')),
          h('div', { style: css.actions },
            h('button', {
              type: 'button', style: css.button, disabled: busy !== '' || !configured,
              onClick: () => loadWorkspaces(true),
            }, busy === 'workspaces' ? '刷新中…' : '刷新列表'),
            h('button', {
              type: 'button', style: css.button, disabled: busy !== '' || !configured,
              onClick: publish,
            }, busy === 'publish' ? '发布中…' : '发布本机终端'),
            h('button', {
              type: 'button', style: { ...css.button, ...(dirty ? css.primary : {}) },
              disabled: busy !== '' || !dirty, onClick: saveSelections,
            }, '保存选择'),
            h('button', {
              type: 'button', style: { ...css.button, ...css.primary },
              disabled: busy !== '' || !configured,
              onClick: syncSelected,
            }, busy === 'sync' ? '同步中…' : '同步选中'))),
        catalogue === null
          ? h('p', { style: css.note }, configured ? '正在读取共享工作区……' : '本地终端信息已就绪。')
          : h('div', { style: css.statGrid },
            h(Stat, { value: String(catalogue.totals.remote), label: '远端工作区' }),
            h(Stat, { value: String(catalogue.totals.linked), label: '本机已关联' }),
            h(Stat, { value: String(catalogue.totals.selected), label: '已选择同步' }),
            h(Stat, { value: formatBytes(catalogue.totals.bytes), label: '远端文件总量' })),
        catalogue?.refreshedAt
          ? h('p', { style: css.note }, `刷新于 ${formatTime(catalogue.refreshedAt)}`)
          : null,
        dirty
          ? h('p', { style: css.warnNote }, '选择有未保存的改动；点「保存选择」或直接「同步选中」会先保存。')
          : null)

      const workspacesBody = h('div', { style: css.viewBody },
        connectionCard,
        !configured
          ? h('div', { style: css.notice }, '填写 WebDAV 地址后，这里会列出所有终端共享的工作区。')
          : null,
        confirmUnlink !== null
          ? h('div', { style: css.inlineConfirm },
            h('span', null,
              `取消「${confirmUnlink.title}」在本机的关联？`
              + (confirmUnlink.localId ? ' 漫游创建的工作区登记会被移除，文件保留。' : '')),
            h('button', {
              type: 'button', style: { ...css.button, ...css.danger }, disabled: busy !== '',
              onClick: () => doUnlink(confirmUnlink),
            }, busy === `unlink:${confirmUnlink.id}` ? '处理中…' : '确认取消关联'),
            h('button', {
              type: 'button', style: css.button, disabled: busy !== '',
              onClick: () => setConfirmUnlink(null),
            }, '返回'))
          : null,
        h('section', { style: css.card },
          h('div', { style: css.headRow },
            h('div', { style: css.headText },
              h('h2', { style: css.title }, '共享工作区'),
              h('p', { style: css.sub }, '每一行单独决定：同步方向、是否带项目文件、是否带会话历史。'))),
          rows.length === 0
            ? h('div', { style: css.empty },
              configured ? '远端还没有工作区。先在本机工作区一栏「共享到远端」。' : '未配置远端。')
            : h('div', { style: css.list }, rows.map(row => h(WorkspaceRow, {
              key: row.id,
              row,
              selection: draft[row.id] ?? row.selection,
              busy,
              dirty: draft[row.id] !== undefined && JSON.stringify(draft[row.id]) !== JSON.stringify(row.selection),
              onSelection: patch => updateSelection(row.id, patch),
              onSync: () => syncOne(row.id),
              onUnlink: () => setConfirmUnlink(row),
            })))),
        h('section', { style: css.card },
          h('div', { style: css.headRow },
            h('div', { style: css.headText },
              h('h2', { style: css.title }, '本机工作区（未共享）'),
              h('p', { style: css.sub }, '只列出还没有出现在远端的工作区；共享后其他终端就能选择下载。'))),
          localRows.length === 0
            ? h('div', { style: css.empty }, '没有未共享的本机工作区。')
            : h('div', { style: css.list }, localRows.map(row => h(LocalRow, {
              key: row.id,
              row,
              selection: draft[row.id] ?? row.selection,
              busy,
              onShare: () => shareLocal(row),
            })))))

      const terminalComparison = terminal => {
        const comparison = terminal.comparison ?? {}
        const lines = []
        for (const plugin of comparison.plugins?.missingHere ?? []) {
          lines.push(`本机缺少插件：${plugin.name}${plugin.version ? `@${plugin.version}` : ''}`)
        }
        for (const plugin of comparison.plugins?.different ?? []) {
          lines.push(`版本不同：${plugin.name} 本机 ${plugin.mine} / 对方 ${plugin.theirs}`)
        }
        for (const plugin of comparison.plugins?.missingThere ?? []) {
          lines.push(`对方缺少插件：${plugin.name}${plugin.version ? `@${plugin.version}` : ''}`)
        }
        for (const item of comparison.environment ?? []) {
          lines.push(`环境不同：${item.label} 本机 ${item.mine || '—'} / 对方 ${item.theirs || '—'}`)
        }
        return lines
      }

      const fleetBody = h('div', { style: css.viewBody },
        h('section', { style: css.card },
          h('div', { style: css.headRow },
            h('div', { style: css.headText },
              h('h2', { style: css.title }, '本机终端'),
              h('p', { style: css.sub }, '发布后，其他终端会看到这份插件、运行时和工作区清单。')),
            h('div', { style: css.actions },
              h('button', {
                type: 'button', style: css.button, disabled: busy !== '',
                onClick: () => loadFleet(true),
              }, busy === 'fleet' ? '刷新中…' : '刷新终端'),
              h('button', {
                type: 'button', style: { ...css.button, ...css.primary }, disabled: busy !== '' || !configured,
                onClick: publish,
              }, busy === 'publish' ? '发布中…' : '发布本机信息'))),
          fleet === null
            ? h('p', { style: css.note }, '正在读取终端信息……')
            : h('div', null,
              h('div', { style: css.metaGrid },
                h('div', { style: css.metaItem }, h('span', { style: css.metaLabel }, '设备名称'), h('span', { style: css.mono }, fleet.self.machineName || '—')),
                h('div', { style: css.metaItem }, h('span', { style: css.metaLabel }, '终端 ID'), h('span', { style: css.mono }, shortId(fleet.self.terminalId, 18))),
                h('div', { style: css.metaItem }, h('span', { style: css.metaLabel }, '系统'), h('span', { style: css.mono }, `${fleet.self.platform} ${fleet.self.arch} ${fleet.self.release}`)),
                h('div', { style: css.metaItem }, h('span', { style: css.metaLabel }, 'Node / DSH'), h('span', { style: css.mono }, `${fleet.self.node || '—'} / ${fleet.self.dsh || '—'}`)),
                h('div', { style: css.metaItem }, h('span', { style: css.metaLabel }, 'Profile'), h('span', { style: css.mono }, fleet.self.profile || '—')),
                h('div', { style: css.metaItem }, h('span', { style: css.metaLabel }, '插件 / 工作区'), h('span', { style: css.mono }, `${fleet.self.pluginCount} / ${fleet.self.workspaceCount}`)),
                h('div', { style: css.metaItem }, h('span', { style: css.metaLabel }, '发布时间'), h('span', { style: css.mono }, formatTime(fleet.self.publishedAt)))))),
        h('section', { style: css.card },
          h('h2', { style: css.title }, '其他终端'),
          h('p', { style: css.sub }, '清单是只读的；插件差异用于提醒，不会自动安装。'),
          fleet === null
            ? h('p', { style: css.note }, '正在读取……')
            : fleet.terminals.length === 0
              ? h('div', { style: css.empty }, '远端还没有其他终端。在另一台设备上安装并发布本机信息后，会出现在这里。')
              : h('div', { style: css.list }, fleet.terminals.map(terminal => {
                const lines = terminalComparison(terminal)
                return h('div', { key: terminal.terminalId, style: css.row },
                  h('div', { style: css.rowHead },
                    h('div', { style: css.rowTitleWrap },
                      h('span', { style: css.rowTitle }, terminal.machineName || shortId(terminal.terminalId)),
                      h(Tag, { tone: lines.length === 0 ? 'ok' : 'warn' }, lines.length === 0 ? '与本机一致' : `${lines.length} 处差异`)),
                    h('div', { style: css.tags },
                      h(Tag, { tone: 'idle' }, `${terminal.pluginCount} 个插件`),
                      h(Tag, { tone: 'idle' }, `${terminal.workspaceCount} 个工作区`))),
                  h('div', { style: css.rowMeta },
                    h('span', null, `${terminal.platform} ${terminal.arch} ${terminal.release}`),
                    h('span', null, `Node ${terminal.node || '—'} / DSH ${terminal.dsh || '—'}`),
                    h('span', null, `Profile ${terminal.profile || '—'}`),
                    h('span', null, `发布：${formatTime(terminal.publishedAt)}`)),
                  lines.length === 0
                    ? null
                    : h('div', { style: css.compareBlock },
                      lines.map((line, index) => h('span', { key: index, style: css.compareLine }, line))))
              }))),
        h('p', { style: css.note },
          '会话历史导入后，DSH 会把它们挂到对应工作区下；本机已有同 id 会话时不会覆盖。'))

      const connectionBody = conn === null
        ? h('div', { style: css.viewBody }, h('p', { style: css.sub }, '正在读取配置……'))
        : h('div', { style: css.viewBody },
          h(ConnectionForm, {
            draft: conn,
            busy,
            hasPassword: overview?.connection.hasPassword === true,
            excludeText,
            onExcludeChange: setExcludeText,
            onChange: (key, value) => setConn(current => ({ ...current, [key]: value })),
            onSave: saveConnection,
            onProbe: probe,
          }),
          h('section', { style: css.card },
            h('h2', { style: css.title }, '本机漫游状态'),
            h('div', { style: css.metaGrid },
              h('div', { style: css.metaItem },
                h('span', { style: css.metaLabel }, '终端 ID'),
                h('span', { style: css.mono }, overview?.terminalId ?? '—')),
              h('div', { style: css.metaItem },
                h('span', { style: css.metaLabel }, '首次登记'),
                h('span', { style: css.mono }, formatTime(overview?.firstSeenAt))),
              h('div', { style: css.metaItem },
                h('span', { style: css.metaLabel }, '最近发布'),
                h('span', { style: css.mono }, formatTime(overview?.lastPublishAt))),
              h('div', { style: css.metaItem },
                h('span', { style: css.metaLabel }, '最近同步'),
                h('span', { style: css.mono }, formatTime(overview?.lastSyncAt))),
              h('div', { style: css.metaItem },
                h('span', { style: css.metaLabel }, '状态文件'),
                h('span', { style: css.mono }, overview?.stateFile ?? '—'))),
            h('p', { style: css.note }, '状态文件只保存终端 id、选择、关联和工作区基线，不保存 WebDAV 密码。'),
            h('p', { style: css.note },
              'WebDAV 凭据在 profile 配置里，属于本机；如果要换账号，改完保存即可。')))

      return h('div', { style: css.page },
        header,
        nav,
        view === 'workspaces' ? workspacesBody : view === 'fleet' ? fleetBody : connectionBody,
        reportText !== '' ? h('pre', { style: css.pre }, reportText) : null,
        message === null
          ? null
          : h('pre', { style: { ...css.pre, color: TONE[message.tone] || undefined } }, message.text))
    }

    function SectionIcon(props) {
      const size = props && typeof props.size === 'number' ? props.size : 16
      return h('svg', {
        viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': true,
        style: { display: 'block' },
      },
        h('circle', { cx: 8, cy: 8, r: 6.4, stroke: 'currentColor', strokeWidth: 1.4, fill: 'none', opacity: 0.9 }),
        h('path', { d: 'M10.6 5.4 9.1 8.9 5.6 10.4 7.1 6.9z', fill: 'currentColor' }),
        h('circle', { cx: 8, cy: 8, r: 0.9, fill: 'var(--dsw-alias-bg-base)' }))
    }

    /** The panel rendered in the main column when the sidebar icon is chosen. */
    function MainPanel() {
      return h('div', { style: css.panelScroll },
        h('div', { style: css.panelInner }, h(Panel)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.inject('sidebar.panellist', () => {
          const stopPanel = ctx.slots.register({ name: 'main', key: SECTION_ID }, MainPanel)
          let stopIcon
          try {
            stopIcon = ctx.slots.register({
              name: 'sidebar.panellist', id: SECTION_ID, order: 30, label: MENU_LABEL,
            }, SectionIcon)
          } catch (error) {
            stopPanel?.()
            throw error
          }
          return () => {
            stopIcon?.()
            stopPanel?.()
          }
        }))
      },
    }
  },
})
