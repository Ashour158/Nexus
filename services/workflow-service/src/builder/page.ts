/**
 * The rule builder page.
 *
 * A single self-contained HTML document, served by this service at GET /builder.
 * It is deliberately not part of the frontend app shell: it is an admin tool that
 * lives with the engine, needs no build step, and can be opened from a browser
 * against the same origin that serves the API.
 *
 * What makes it usable by a non-developer:
 *   - every picker is populated from the engine's own catalog (/builder-meta), so
 *     the page cannot offer a module, event, operator or action the engine would
 *     reject;
 *   - the draft is described in sentences as it is typed (/describe);
 *   - problems are listed in plain language against the field they belong to
 *     (/validate) before Save;
 *   - a schedule shows the next real fire times (/preview-schedule);
 *   - a dry run shows what would happen with no side effects (/:id/test);
 *   - every run links to its readable log.
 *
 * No inline event handlers and no third-party assets, so a strict CSP holds.
 */

export const BUILDER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nexus rule builder</title>
<style>
  :root { color-scheme: light; --ink:#0f172a; --muted:#64748b; --line:#e2e8f0; --bg:#f8fafc; --accent:#1d4ed8; --warn:#b45309; --err:#b91c1c; }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; color:var(--ink); background:var(--bg); }
  header { display:flex; gap:16px; align-items:center; padding:12px 20px; background:#fff; border-bottom:1px solid var(--line); position:sticky; top:0; z-index:5; }
  header h1 { font-size:16px; margin:0; font-weight:600; }
  header .spacer { flex:1; }
  main { display:grid; grid-template-columns: 260px 1fr; gap:20px; padding:20px; align-items:start; }
  @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
  section.card { background:#fff; border:1px solid var(--line); border-radius:10px; padding:16px; }
  section.card h2 { font-size:13px; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); margin:0 0 12px; }
  label { display:block; font-size:12px; color:var(--muted); margin:10px 0 4px; }
  input, select, textarea, button { font:inherit; }
  input, select, textarea { width:100%; padding:7px 9px; border:1px solid var(--line); border-radius:7px; background:#fff; color:var(--ink); }
  textarea { min-height:70px; resize:vertical; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:12px; }
  button { padding:7px 12px; border-radius:7px; border:1px solid var(--line); background:#fff; cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button.danger { color:var(--err); border-color:#fecaca; }
  button:disabled { opacity:.5; cursor:not-allowed; }
  .row { display:flex; gap:8px; align-items:end; }
  .row > * { flex:1; }
  .row > .shrink { flex:0 0 auto; }
  ul.rules { list-style:none; margin:0; padding:0; }
  ul.rules li { padding:8px 10px; border-radius:8px; cursor:pointer; display:flex; justify-content:space-between; gap:8px; align-items:center; }
  ul.rules li:hover { background:var(--bg); }
  ul.rules li.active { background:#eef2ff; }
  .pill { font-size:11px; padding:1px 7px; border-radius:999px; background:#f1f5f9; color:var(--muted); white-space:nowrap; }
  .pill.on { background:#dcfce7; color:#166534; }
  .explain { background:#f8fafc; border:1px dashed var(--line); border-radius:8px; padding:12px; font-size:14px; }
  .explain .warn { color:var(--warn); }
  .issues { margin:8px 0 0; padding-left:18px; color:var(--err); font-size:13px; }
  pre { background:#0f172a; color:#e2e8f0; padding:12px; border-radius:8px; overflow:auto; font-size:12px; line-height:1.45; max-height:340px; }
  .muted { color:var(--muted); }
  .small { font-size:12px; }
  .stack > * + * { margin-top:12px; }
  .hidden { display:none; }
  .chips { display:flex; flex-wrap:wrap; gap:6px; }
  .chip { font-size:12px; padding:2px 8px; border:1px solid var(--line); border-radius:999px; background:#fff; }
  table { width:100%; border-collapse:collapse; font-size:13px; }
  th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); }
  th { color:var(--muted); font-weight:500; font-size:12px; }
  td.ok { color:#166534; } td.bad { color:var(--err); }
</style>
</head>
<body>
<header>
  <h1>Nexus rule builder</h1>
  <span class="muted small" id="tenant"></span>
  <span class="spacer"></span>
  <label class="hidden" for="token">Access token</label>
  <input id="token" placeholder="Paste your access token" style="max-width:280px">
  <button id="load">Load</button>
</header>

<main>
  <section class="card">
    <h2>Rules</h2>
    <ul class="rules" id="ruleList"></ul>
    <div class="stack" style="margin-top:12px">
      <button id="newRule" style="width:100%">New rule</button>
    </div>
  </section>

  <div class="stack">
    <section class="card stack">
      <h2>What this rule does</h2>
      <div class="explain" id="explain"><span class="muted">Fill in the rule below and this sentence updates as you type.</span></div>
      <ul class="issues hidden" id="issues"></ul>
    </section>

    <section class="card stack">
      <h2>Rule</h2>
      <div class="row">
        <div><label for="name">Name</label><input id="name" placeholder="Notify owner when a big deal stalls"></div>
        <div><label for="isActive">Status</label>
          <select id="isActive"><option value="true">Active</option><option value="false">Paused</option></select>
        </div>
      </div>
      <div><label for="description">Description (optional)</label><input id="description" placeholder="Why this rule exists"></div>

      <div class="row">
        <div><label for="module">Record type</label><select id="module"></select></div>
        <div><label for="triggerType">Starts when</label><select id="triggerType"></select></div>
      </div>

      <div id="eventRow"><label for="triggerEvent">Event</label><select id="triggerEvent"></select></div>

      <div id="scheduleRow" class="hidden">
        <div class="row">
          <div><label for="cron">Schedule (minute hour day-of-month month day-of-week)</label><input id="cron" placeholder="0 9 * * 1-5"></div>
          <div class="shrink" style="min-width:190px"><label for="timezone">Timezone</label><input id="timezone" placeholder="Africa/Cairo"></div>
        </div>
        <div class="small muted" id="scheduleHint">Example: <code>0 9 * * 1-5</code> runs every weekday at 09:00 in the timezone you enter.</div>
        <div class="chips" id="nextRuns" style="margin-top:8px"></div>
      </div>

      <div id="conditionsBlock">
        <label>Only when (all must be true)</label>
        <div id="conditions" class="stack"></div>
        <button id="addCondition" style="margin-top:8px">Add condition</button>
      </div>

      <div>
        <label>Then do this</label>
        <div id="actions" class="stack"></div>
        <button id="addAction" style="margin-top:8px">Add action</button>
      </div>

      <div class="row" style="margin-top:8px">
        <button class="primary" id="save">Save rule</button>
        <button id="toggle" disabled>Pause / activate</button>
        <button id="dryRun" disabled>Dry run</button>
        <button class="danger" id="deleteRule" disabled>Delete</button>
      </div>
      <div class="small muted" id="status"></div>
    </section>

    <section class="card stack" id="dryRunCard">
      <h2>Dry run</h2>
      <label for="samplePayload">Sample event payload (JSON)</label>
      <textarea id="samplePayload">{"id":"d_123","amount":25000,"stage":"Negotiation","ownerId":"u_1"}</textarea>
      <button id="runDry">Check against this record</button>
      <div id="dryRunResult" class="small"></div>
    </section>

    <section class="card stack">
      <h2>Runs</h2>
      <table>
        <thead><tr><th>When</th><th>Status</th><th>Started by</th><th></th></tr></thead>
        <tbody id="runs"><tr><td colspan="4" class="muted small">Save a rule to see its runs.</td></tr></tbody>
      </table>
      <pre id="runLog" class="hidden"></pre>
    </section>
  </div>
</main>

<script>
(function () {
  var API = '/api/v1';
  var state = { meta: null, rules: [], current: null, draft: null, conditions: [], actions: [] };
  var $ = function (id) { return document.getElementById(id); };

  function token() { return localStorage.getItem('nexus.token') || ''; }
  function setStatus(text, bad) { var el = $('status'); el.textContent = text || ''; el.style.color = bad ? 'var(--err)' : 'var(--muted)'; }

  function api(path, options) {
    options = options || {};
    var headers = { 'content-type': 'application/json' };
    if (token()) headers.authorization = 'Bearer ' + token();
    return fetch(API + path, {
      method: options.method || 'GET',
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    }).then(function (res) {
      if (res.status === 204) return null;
      var ct = res.headers.get('content-type') || '';
      if (ct.indexOf('application/json') === -1) return res.text();
      return res.json().then(function (json) {
        if (!res.ok) throw new Error((json && json.error && json.error.message) || ('Request failed: ' + res.status));
        return json;
      });
    });
  }

  function option(value, label) {
    var o = document.createElement('option');
    o.value = value; o.textContent = label;
    return o;
  }

  function fillMeta() {
    var moduleSelect = $('module');
    moduleSelect.innerHTML = '';
    state.meta.modules.forEach(function (m) { moduleSelect.appendChild(option(m.module, m.module.charAt(0).toUpperCase() + m.module.slice(1))); });

    var typeSelect = $('triggerType');
    typeSelect.innerHTML = '';
    state.meta.triggerTypes.forEach(function (t) { typeSelect.appendChild(option(t.value, t.label)); });

    typeSelect.addEventListener('change', syncTriggerUi);
    moduleSelect.addEventListener('change', function () { syncTriggerUi(); renderConditions(); scheduleDescribe(); });
    $('triggerEvent').addEventListener('change', scheduleDescribe);
  }

  function syncTriggerUi() {
    var type = $('triggerType').value;
    var isSchedule = type === 'schedule';
    $('scheduleRow').classList.toggle('hidden', !isSchedule);
    $('eventRow').classList.toggle('hidden', isSchedule);
    $('conditionsBlock').classList.toggle('hidden', isSchedule);
    if (!isSchedule) {
      var moduleName = $('module').value;
      var mod = state.meta.modules.filter(function (m) { return m.module === moduleName; })[0];
      var select = $('triggerEvent');
      select.innerHTML = '';
      (mod ? mod.triggerEvents : []).forEach(function (e) { select.appendChild(option(e, e)); });
    } else {
      previewSchedule();
    }
    scheduleDescribe();
  }

  function previewSchedule() {
    var body = { triggerConfig: { schedule: { cron: $('cron').value, timezone: $('timezone').value || 'UTC' } }, count: 5 };
    api('/automation-rules/preview-schedule', { method: 'POST', body: body }).then(function (res) {
      var data = res.data;
      var box = $('nextRuns');
      box.innerHTML = '';
      if (!data.valid) {
        $('scheduleHint').textContent = data.error;
        $('scheduleHint').style.color = 'var(--err)';
        return;
      }
      $('scheduleHint').textContent = data.description;
      $('scheduleHint').style.color = 'var(--muted)';
      (data.nextRuns || []).forEach(function (iso) {
        var chip = document.createElement('span');
        chip.className = 'chip';
        chip.textContent = new Date(iso).toLocaleString();
        box.appendChild(chip);
      });
    }).catch(function () {});
  }

  function moduleFields() {
    var moduleName = $('module').value;
    var mod = state.meta.modules.filter(function (m) { return m.module === moduleName; })[0];
    return mod ? mod.fields : [{ name: 'id', type: 'string', label: 'ID' }];
  }

  // Operators as a person would say them, not as the engine stores them.
  var OPERATOR_LABELS = {
    eq: 'is',
    neq: 'is not',
    gt: 'is greater than',
    gte: 'is at least',
    lt: 'is less than',
    lte: 'is at most',
    contains: 'contains',
    not_contains: 'does not contain',
    in: 'is one of',
    not_in: 'is not one of',
    exists: 'is set',
    is_empty: 'is empty',
    starts_with: 'starts with'
  };

  function renderConditions() {
    var host = $('conditions');
    host.innerHTML = '';
    state.conditions.forEach(function (condition, index) {
      var row = document.createElement('div');
      row.className = 'row';

      var field = document.createElement('select');
      moduleFields().forEach(function (f) {
        var o = option(f.name, f.label); if (f.name === condition.field) o.selected = true; field.appendChild(o);
      });
      field.addEventListener('change', function () { condition.field = field.value; scheduleDescribe(); });

      var operator = document.createElement('select');
      state.meta.operators.forEach(function (op) {
        var o = option(op, OPERATOR_LABELS[op] || op.replace(/_/g, ' ')); if (op === condition.operator) o.selected = true; operator.appendChild(o);
      });
      operator.addEventListener('change', function () { condition.operator = operator.value; scheduleDescribe(); });

      var value = document.createElement('input');
      value.placeholder = 'value';
      value.value = condition.value === undefined || condition.value === null ? '' : String(condition.value);
      value.addEventListener('input', function () {
        var raw = value.value;
        condition.value = raw !== '' && !isNaN(Number(raw)) ? Number(raw) : raw;
        scheduleDescribe();
      });

      var remove = document.createElement('button');
      remove.className = 'shrink danger';
      remove.textContent = 'Remove';
      remove.addEventListener('click', function () {
        state.conditions.splice(index, 1); renderConditions(); scheduleDescribe();
      });

      row.appendChild(field); row.appendChild(operator); row.appendChild(value); row.appendChild(remove);
      host.appendChild(row);
    });
  }

  // Plain-language names, so nobody has to read a machine key to use the builder.
  var ACTION_TYPE_LABELS = {
    SEND_NOTIFICATION: 'Send a notification',
    NOTIFY: 'Send a notification',
    CREATE_TASK: 'Create a task',
    CREATE_ACTIVITY: 'Create an activity',
    EMAIL: 'Send an email',
    SEND_EMAIL: 'Send an email',
    WEBHOOK: 'Call a webhook',
    UPDATE_FIELD: 'Update a field on the record',
    SET_FIELD: 'Update a field on the record',
    ASSIGN: 'Assign the record to someone'
  };

  // key = what the engine reads, label = what the person filling the form reads.
  var ACTION_CONFIG_FIELDS = {
    SEND_NOTIFICATION: [
      { key: 'userIdField', label: 'Send to the person in this field', placeholder: 'e.g. ownerId' },
      { key: 'title', label: 'Title', placeholder: 'e.g. Big deal moved stage' },
      { key: 'body', label: 'Message', placeholder: 'Optional text the person will read' }
    ],
    NOTIFY: [
      { key: 'userIdField', label: 'Send to the person in this field', placeholder: 'e.g. ownerId' },
      { key: 'title', label: 'Title', placeholder: 'e.g. Big deal moved stage' },
      { key: 'body', label: 'Message', placeholder: 'Optional text the person will read' }
    ],
    CREATE_TASK: [
      { key: 'subject', label: 'Task name', placeholder: 'e.g. Call the buyer back' },
      { key: 'ownerIdField', label: 'Assign to the person in this field', placeholder: 'e.g. ownerId' },
      { key: 'dueInHours', label: 'Due in (hours)', placeholder: 'e.g. 24' }
    ],
    CREATE_ACTIVITY: [
      { key: 'type', label: 'Activity type', placeholder: 'e.g. CALL' },
      { key: 'subject', label: 'Activity subject', placeholder: 'e.g. Follow-up call' },
      { key: 'ownerIdField', label: 'Assign to the person in this field', placeholder: 'e.g. ownerId' }
    ],
    EMAIL: [
      { key: 'toField', label: 'Send to the address in this field', placeholder: 'e.g. email' },
      { key: 'subject', label: 'Subject', placeholder: 'e.g. Your renewal is due' },
      { key: 'body', label: 'Message', placeholder: 'Text of the email' }
    ],
    SEND_EMAIL: [
      { key: 'toField', label: 'Send to the address in this field', placeholder: 'e.g. email' },
      { key: 'subject', label: 'Subject', placeholder: 'e.g. Your renewal is due' },
      { key: 'body', label: 'Message', placeholder: 'Text of the email' }
    ],
    WEBHOOK: [
      { key: 'url', label: 'Address to call', placeholder: 'https://example.com/hook' },
      { key: 'method', label: 'Method', placeholder: 'POST' }
    ],
    UPDATE_FIELD: [
      { key: 'entity', label: 'Record type', placeholder: 'e.g. deal' },
      { key: 'field', label: 'Field to change', placeholder: 'e.g. stage' },
      { key: 'value', label: 'New value', placeholder: 'e.g. Negotiation' }
    ],
    SET_FIELD: [
      { key: 'entity', label: 'Record type', placeholder: 'e.g. deal' },
      { key: 'field', label: 'Field to change', placeholder: 'e.g. stage' },
      { key: 'value', label: 'New value', placeholder: 'e.g. Negotiation' }
    ],
    ASSIGN: [
      { key: 'entity', label: 'Record type', placeholder: 'e.g. deal' },
      { key: 'userId', label: 'Person to assign it to', placeholder: 'e.g. user id' }
    ]
  };

  function renderActions() {
    var host = $('actions');
    host.innerHTML = '';
    state.actions.forEach(function (action, index) {
      var wrap = document.createElement('div');
      wrap.style.border = '1px solid var(--line)';
      wrap.style.borderRadius = '8px';
      wrap.style.padding = '10px';

      var head = document.createElement('div');
      head.className = 'row';
      var type = document.createElement('select');
      state.meta.actionTypes.forEach(function (t) {
        var o = option(t, ACTION_TYPE_LABELS[t] || t); if (t === action.type) o.selected = true; type.appendChild(o);
      });
      var remove = document.createElement('button');
      remove.className = 'shrink danger'; remove.textContent = 'Remove';
      remove.addEventListener('click', function () { state.actions.splice(index, 1); renderActions(); scheduleDescribe(); });
      type.addEventListener('change', function () { action.type = type.value; action.config = {}; renderActions(); scheduleDescribe(); });
      head.appendChild(type); head.appendChild(remove);
      wrap.appendChild(head);

      var configHost = document.createElement('div');
      configHost.className = 'row';
      configHost.style.marginTop = '8px';
      (ACTION_CONFIG_FIELDS[action.type] || []).forEach(function (spec) {
        var key = spec.key;
        var cell = document.createElement('div');
        var label = document.createElement('label');
        label.textContent = spec.label;
        var input = document.createElement('input');
        if (spec.placeholder) input.placeholder = spec.placeholder;
        input.value = action.config && action.config[key] !== undefined ? String(action.config[key]) : '';
        input.addEventListener('input', function () {
          action.config = action.config || {};
          action.config[key] = input.value;
          scheduleDescribe();
        });
        cell.appendChild(label); cell.appendChild(input);
        configHost.appendChild(cell);
      });
      wrap.appendChild(configHost);
      host.appendChild(wrap);
    });
  }

  function draft() {
    var type = $('triggerType').value;
    var triggerConfig = {};
    if (type === 'schedule') {
      triggerConfig = { schedule: { cron: $('cron').value, timezone: $('timezone').value || 'UTC' } };
    }
    return {
      name: $('name').value,
      description: $('description').value || undefined,
      module: $('module').value,
      triggerType: type,
      triggerEvent: type === 'schedule' ? 'schedule' : $('triggerEvent').value,
      triggerConfig: triggerConfig,
      conditions: type === 'schedule' ? [] : state.conditions,
      actions: state.actions,
      isActive: $('isActive').value === 'true'
    };
  }

  var describeTimer = null;
  function scheduleDescribe() {
    if (!state.meta) return;
    clearTimeout(describeTimer);
    describeTimer = setTimeout(function () {
      var body = draft();
      api('/automation-rules/describe', { method: 'POST', body: body }).then(function (res) {
        $('explain').textContent = res.data.summary;
        if (res.data.warnings && res.data.warnings.length) {
          var warn = document.createElement('div');
          warn.className = 'warn small';
          warn.style.marginTop = '6px';
          warn.textContent = res.data.warnings.join(' ');
          $('explain').appendChild(warn);
        }
      }).catch(function () {});
      api('/automation-rules/validate', { method: 'POST', body: body }).then(function (res) {
        var list = $('issues');
        list.innerHTML = '';
        if (!res.data.issues.length) { list.classList.add('hidden'); return; }
        list.classList.remove('hidden');
        res.data.issues.forEach(function (issue) {
          var li = document.createElement('li');
          li.textContent = issue.message;
          list.appendChild(li);
        });
      }).catch(function () {});
    }, 220);
  }

  function loadRules() {
    return api('/automation-rules').then(function (res) {
      state.rules = res.data || [];
      var list = $('ruleList');
      list.innerHTML = '';
      if (!state.rules.length) {
        var empty = document.createElement('li');
        empty.className = 'muted small'; empty.textContent = 'No rules yet.';
        list.appendChild(empty);
        return;
      }
      state.rules.forEach(function (rule) {
        var li = document.createElement('li');
        if (state.current && state.current.id === rule.id) li.className = 'active';
        var name = document.createElement('span');
        name.textContent = rule.name;
        var pill = document.createElement('span');
        pill.className = 'pill' + (rule.isActive ? ' on' : '');
        pill.textContent = rule.isActive ? 'active' : 'paused';
        li.appendChild(name); li.appendChild(pill);
        li.addEventListener('click', function () { openRule(rule.id); });
        list.appendChild(li);
      });
    });
  }

  function openRule(id) {
    api('/automation-rules/' + id).then(function (res) {
      var rule = res.data;
      state.current = rule;
      state.conditions = (rule.conditions || []).map(function (c) { return { field: c.field, operator: c.operator, value: c.value }; });
      state.actions = (rule.actions || []).map(function (a) { return { type: a.type, config: a.config || {} }; });

      $('name').value = rule.name || '';
      $('description').value = rule.description || '';
      $('module').value = rule.module;
      $('triggerType').value = rule.triggerType || 'record_action';
      syncTriggerUi();
      if ((rule.triggerType || '') === 'schedule') {
        var schedule = (rule.triggerConfig && rule.triggerConfig.schedule) || {};
        $('cron').value = schedule.cron || '';
        $('timezone').value = schedule.timezone || '';
        previewSchedule();
      } else {
        $('triggerEvent').value = rule.triggerEvent;
      }
      renderConditions(); renderActions(); scheduleDescribe();
      $('toggle').disabled = false; $('dryRun').disabled = false; $('deleteRule').disabled = false;
      loadRuns(rule.id);
      loadRules();
    }).catch(function (err) { setStatus(err.message, true); });
  }

  function loadRuns(ruleId) {
    api('/automation-rules/' + ruleId + '/runs').then(function (res) {
      var body = $('runs');
      body.innerHTML = '';
      var runs = res.data || [];
      if (!runs.length) {
        var tr = document.createElement('tr');
        var td = document.createElement('td');
        td.colSpan = 4; td.className = 'muted small'; td.textContent = 'This rule has not run yet.';
        tr.appendChild(td); body.appendChild(tr); return;
      }
      runs.forEach(function (run) {
        var tr = document.createElement('tr');
        var when = document.createElement('td'); when.textContent = new Date(run.ranAt).toLocaleString();
        var status = document.createElement('td');
        status.textContent = run.status;
        status.className = run.status === 'SUCCESS' ? 'ok' : (run.status === 'FAILED' ? 'bad' : '');
        var by = document.createElement('td'); by.textContent = run.triggerKind === 'schedule' ? 'schedule' : 'record event';
        var open = document.createElement('td');
        var button = document.createElement('button');
        button.textContent = 'Read log';
        button.addEventListener('click', function () { showLog(ruleId, run.id); });
        open.appendChild(button);
        tr.appendChild(when); tr.appendChild(status); tr.appendChild(by); tr.appendChild(open);
        body.appendChild(tr);
      });
    }).catch(function () {});
  }

  function showLog(ruleId, runId) {
    api('/automation-rules/' + ruleId + '/runs/' + runId + '/log').then(function (text) {
      var pre = $('runLog');
      pre.classList.remove('hidden');
      pre.textContent = typeof text === 'string' ? text : JSON.stringify(text, null, 2);
      pre.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }).catch(function (err) { setStatus(err.message, true); });
  }

  function newRule() {
    state.current = null;
    state.conditions = []; state.actions = [{ type: 'SEND_NOTIFICATION', config: {} }];
    $('name').value = ''; $('description').value = '';
    $('triggerType').value = 'record_action';
    syncTriggerUi(); renderConditions(); renderActions(); scheduleDescribe();
    $('toggle').disabled = true; $('dryRun').disabled = true; $('deleteRule').disabled = true;
    $('runLog').classList.add('hidden');
    loadRules();
  }

  function save() {
    var body = draft();
    var request = state.current
      ? api('/automation-rules/' + state.current.id, { method: 'PATCH', body: body })
      : api('/automation-rules', { method: 'POST', body: body });
    request.then(function (res) {
      setStatus('Saved.');
      openRule(res.data.id);
      loadRules();
    }).catch(function (err) { setStatus(err.message, true); });
  }

  $('load').addEventListener('click', function () {
    localStorage.setItem('nexus.token', $('token').value.trim());
    boot();
  });
  $('newRule').addEventListener('click', newRule);
  $('addCondition').addEventListener('click', function () {
    var fields = moduleFields();
    state.conditions.push({ field: fields[0].name, operator: 'eq', value: '' });
    renderConditions(); scheduleDescribe();
  });
  $('addAction').addEventListener('click', function () {
    state.actions.push({ type: 'SEND_NOTIFICATION', config: {} });
    renderActions(); scheduleDescribe();
  });
  $('save').addEventListener('click', save);
  $('toggle').addEventListener('click', function () {
    if (!state.current) return;
    api('/automation-rules/' + state.current.id + '/toggle', { method: 'POST' })
      .then(function () { openRule(state.current.id); })
      .catch(function (err) { setStatus(err.message, true); });
  });
  $('deleteRule').addEventListener('click', function () {
    if (!state.current) return;
    if (!confirm('Delete this rule? Its run history stays for audit.')) return;
    api('/automation-rules/' + state.current.id, { method: 'DELETE' })
      .then(function () { newRule(); setStatus('Rule deleted.'); })
      .catch(function (err) { setStatus(err.message, true); });
  });
  $('dryRun').addEventListener('click', function () {
    if (!state.current) return;
    var payload;
    try { payload = JSON.parse($('samplePayload').value || '{}'); }
    catch (e) { setStatus('The sample payload is not valid JSON.', true); return; }
    api('/automation-rules/' + state.current.id + '/test', { method: 'POST', body: { payload: payload } })
      .then(function (res) { renderDryRun(res.data); })
      .catch(function (err) { setStatus(err.message, true); });
  });
  $('runDry').addEventListener('click', function () { $('dryRun').click(); });
  ['name', 'description'].forEach(function (id) { $(id).addEventListener('input', scheduleDescribe); });
  $('cron').addEventListener('input', previewSchedule);
  $('timezone').addEventListener('input', previewSchedule);

  function renderDryRun(data) {
    var host = $('dryRunResult');
    host.innerHTML = '';
    var matched = document.createElement('div');
    matched.textContent = data.matched
      ? 'This record matches every condition, so the actions would run.'
      : 'This record does not match, so nothing would run.';
    host.appendChild(matched);
    var list = document.createElement('ul');
    (data.conditions || []).forEach(function (c) {
      var li = document.createElement('li');
      li.textContent = (c.condition && c.condition.field ? c.condition.field : 'condition') + ': ' + (c.matched ? 'matched' : 'did not match');
      list.appendChild(li);
    });
    (data.actions || []).forEach(function (a) {
      var li = document.createElement('li');
      li.textContent = a.error ? (a.type + ': ' + a.error) : (a.type + ': would run');
      list.appendChild(li);
    });
    host.appendChild(list);
    var note = document.createElement('div');
    note.className = 'muted small';
    note.textContent = 'Dry run only: nothing was sent, written or published.';
    host.appendChild(note);
  }

  function boot() {
    $('token').value = token();
    api('/automation-rules/builder-meta').then(function (res) {
      state.meta = res.data;
      fillMeta();
      newRule();
      return loadRules();
    }).catch(function (err) {
      setStatus('Could not load the builder: ' + err.message + '. Paste a valid access token and press Load.', true);
    });
  }

  boot();
})();
</script>
</body>
</html>`;
