/**
 * <piyapi-memories>: lets one end user see, search, correct and forget what an app's PiyAPI memory holds about them.
 *
 * Framework-free custom element, no dependencies, no network access other than the PiyAPI end-user routes. It needs
 * an end-user token (pyeu_, from POST /api/v1/end-user-tokens on the developer's server); the token decides the
 * namespace and which buttons appear (read, forget, correct).
 *
 *   <script src="piyapi-memories.js"></script>
 *   <piyapi-memories api-base="https://api.piyapi.cloud"></piyapi-memories>
 *   el.token = 'pyeu_...';   // or the token attribute
 *
 * Events (bubbling, composed): piyapi-token-expired (set a new token), piyapi-forgotten {id}, piyapi-corrected {id},
 * piyapi-exported {count}, piyapi-forgotten-all {count}, piyapi-memory-mode {memory_mode}, piyapi-error {status, code}.
 *
 * Safety: every value from the API is written with textContent (never as HTML); the token is sent only in the
 * Authorization header, with credentials omitted and no referrer. Plain script (no import/export) so it runs as a
 * classic or module script and under a strict CSP (the stylesheet's hash is in the README).
 */
(function () {
  'use strict';

  var STYLES = [
    ':host { display: block; font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; color: #1f2328; }',
    '* { box-sizing: border-box; }',
    // The hidden attribute must win over the display of .actions (flex), or hidden rows and footers still show.
    '[hidden] { display: none !important; }',
    'h2 { font-size: 1.1em; margin: 0 0 8px; }',
    'form { display: flex; gap: 6px; margin: 0 0 8px; }',
    'input, textarea { font: inherit; padding: 6px 8px; border: 1px solid #8c959f; border-radius: 6px; }',
    'input { flex: 1; min-width: 0; }',
    'input[type="checkbox"] { flex: none; padding: 0; vertical-align: middle; }',
    'textarea { width: 100%; min-height: 5em; }',
    'button { font: inherit; padding: 4px 10px; border: 1px solid #8c959f; border-radius: 6px; background: #f6f8fa; color: inherit; cursor: pointer; }',
    'button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid #0969da; outline-offset: 1px; }',
    'button.danger { border-color: #cf222e; color: #a40e26; }',
    'ul { list-style: none; margin: 0; padding: 0; }',
    'li { border-top: 1px solid #d0d7de; padding: 8px 0; }',
    '.content { margin: 0 0 4px; white-space: pre-wrap; overflow-wrap: anywhere; }',
    '.meta { color: #59636e; font-size: 0.9em; margin: 0 0 4px; }',
    '.actions { display: flex; gap: 6px; flex-wrap: wrap; }',
    '.why { margin: 6px 0 0; padding: 6px 8px; background: #f6f8fa; border-radius: 6px; font-size: 0.9em; }',
    '.why dt { font-weight: 600; } .why dd { margin: 0 0 4px; overflow-wrap: anywhere; }',
    '.status { min-height: 1.4em; color: #59636e; margin: 4px 0; }',
    '.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }',
    '@media (prefers-color-scheme: dark) {',
    '  :host { color: #e6edf3; }',
    '  input, textarea, button { background: #161b22; color: #e6edf3; border-color: #6e7681; }',
    '  .meta, .status { color: #9198a1; } li { border-color: #30363d; } .why { background: #161b22; }',
    // The light theme's dark red is unreadable on a dark background (contrast about 2:1): a light red here.
    '  button.danger { border-color: #f85149; color: #ff7b72; }',
    '}',
  ].join('\n');

  var PAGE = 20;

  /** Make an element with optional text and attributes. */
  function el(tag, text, attrs) {
    var node = document.createElement(tag);
    if (text !== undefined && text !== null) {
      node.textContent = String(text);
    }
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        node.setAttribute(k, attrs[k]);
      });
    }
    return node;
  }

  function formatDate(value) {
    if (!value) {
      return '';
    }
    var d = new Date(value);
    return isNaN(d.getTime()) ? '' : d.toLocaleString();
  }

  /**
   * The API origin without trailing slashes. An `http:` origin is refused unless its host is this machine (localhost,
   * 127.0.0.1, [::1], *.localhost): every call carries the end-user token, which would otherwise cross the network in
   * clear (register GOV-19, 14 Dec 2026). An empty base (the page's own origin) and `https:` are unchanged.
   * @param apiBase API origin, e.g. https://api.piyapi.cloud
   */
  function checkedBase(apiBase) {
    var base = String(apiBase || '').replace(/\/+$/, '');
    if (/^http:/i.test(base)) {
      var host = '';
      try {
        host = new URL(base).hostname.toLowerCase();
      } catch (e) {
        host = '';
      }
      var local =
        host === 'localhost' ||
        host === '127.0.0.1' ||
        host === '[::1]' ||
        host.slice(-10) === '.localhost';
      if (!local) {
        throw new Error(
          'piyapi-memories: api-base must use https (http only for localhost): the token would be sent in clear'
        );
      }
    }
    return base;
  }

  /**
   * The end-user API: one function per route. Exposed as PiyapiMemories.client for apps that draw their own UI.
   * @param apiBase API origin, e.g. https://api.piyapi.cloud
   * @param token The end-user token
   * @param fetchImpl fetch (tests pass their own)
   */
  function createClient(apiBase, token, fetchImpl) {
    var base = checkedBase(apiBase) + '/api/v1/end-user';
    var doFetch = fetchImpl || window.fetch.bind(window);
    function call(method, path, body) {
      var headers = { Authorization: 'Bearer ' + token };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      return doFetch(base + path, {
        method: method,
        headers: headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      }).then(function (res) {
        return res.json().then(
          function (data) {
            return { ok: res.ok, status: res.status, data: data || {} };
          },
          function () {
            return { ok: res.ok, status: res.status, data: {} };
          }
        );
      });
    }
    var id = function (memoryId) {
      return encodeURIComponent(memoryId);
    };
    return {
      session: function () {
        return call('GET', '/session');
      },
      list: function (opts) {
        var params = new URLSearchParams();
        params.set('limit', String((opts && opts.limit) || PAGE));
        params.set('offset', String((opts && opts.offset) || 0));
        if (opts && opts.q) {
          params.set('q', opts.q);
        }
        return call('GET', '/memories?' + params.toString());
      },
      get: function (memoryId) {
        return call('GET', '/memories/' + id(memoryId));
      },
      why: function (memoryId) {
        return call('GET', '/memories/' + id(memoryId) + '/why');
      },
      forget: function (memoryId) {
        return call('DELETE', '/memories/' + id(memoryId));
      },
      correct: function (memoryId, content, forgetPrevious) {
        var body = { content: content };
        if (forgetPrevious) {
          body.forget_previous = true;
        }
        return call('PATCH', '/memories/' + id(memoryId), body);
      },
      exportAll: function () {
        return call('GET', '/memories/export');
      },
      /** Preview a forget of everything (no query) or of what matches; confirm with the token it returns. */
      forgetPreview: function (query) {
        return call('POST', '/memories/forget', query ? { query: query } : {});
      },
      forgetConfirm: function (confirmToken) {
        return call('POST', '/memories/forget', { confirm_token: confirmToken });
      },
      /** The memories about this user one answer used: pass the answer's X-Request-ID. */
      answerReceipt: function (requestId) {
        return call('GET', '/answers/' + encodeURIComponent(requestId));
      },
      setMemoryMode: function (mode) {
        return call('PUT', '/settings', { memory_mode: mode });
      },
    };
  }

  var Base = typeof HTMLElement === 'undefined' ? function () {} : HTMLElement;

  class PiyapiMemories extends Base {
    static get observedAttributes() {
      return ['token', 'api-base', 'heading'];
    }

    constructor() {
      super();
      this._token = '';
      this._rights = [];
      this._items = [];
      this._total = 0;
      this._query = '';
      this._generation = 0;
      var root = this.attachShadow({ mode: 'open' });
      root.appendChild(el('style', STYLES));
      this._heading = el('h2', this.getAttribute('heading') || 'What this app remembers about you');
      var form = el('form', null, { role: 'search' });
      var label = el('label', 'Search memories', { for: 'q', class: 'visually-hidden' });
      this._search = el('input', null, {
        id: 'q',
        type: 'search',
        autocomplete: 'off',
        placeholder: 'Search',
      });
      form.appendChild(label);
      form.appendChild(this._search);
      form.appendChild(el('button', 'Search', { type: 'submit' }));
      form.addEventListener('submit', this._onSearch.bind(this));
      this._status = el('p', '', { class: 'status', role: 'status', 'aria-live': 'polite' });
      this._list = el('ul', null, { 'aria-label': 'Memories' });
      this._more = el('button', 'Show more', { type: 'button', hidden: '' });
      this._more.addEventListener('click', this._load.bind(this, true));
      this._download = el('button', 'Download my data', { type: 'button', hidden: '' });
      this._download.addEventListener('click', this._downloadAll.bind(this));
      this._forgetAll = el('button', 'Forget everything', {
        type: 'button',
        class: 'danger',
        hidden: '',
      });
      this._forgetAll.addEventListener('click', this._confirmForgetAll.bind(this));
      this._memorySwitch = el('button', 'Turn memory off', { type: 'button', hidden: '' });
      this._memorySwitch.addEventListener('click', this._toggleMemory.bind(this));
      // What the app set for this user's memory (on or off, retention, erasure), from GET /session.
      this._policy = el('p', '', { class: 'meta' });
      var footer = el('div', null, { class: 'actions' });
      this._footer = footer;
      footer.appendChild(this._more);
      footer.appendChild(this._download);
      footer.appendChild(this._memorySwitch);
      footer.appendChild(this._forgetAll);
      [this._heading, this._policy, form, this._status, this._list, footer].forEach(function (n) {
        root.appendChild(n);
      });
    }

    get token() {
      return this._token;
    }

    set token(value) {
      this._token = typeof value === 'string' ? value.trim() : '';
      this._start();
    }

    get apiBase() {
      return this.getAttribute('api-base') || '';
    }

    set apiBase(value) {
      this.setAttribute('api-base', value);
    }

    attributeChangedCallback(name, _old, value) {
      if (name === 'token') {
        this.token = value || '';
      } else if (name === 'heading') {
        this._heading.textContent = value || 'What this app remembers about you';
      } else if (name === 'api-base' && this._token) {
        this._start();
      }
    }

    _client() {
      return createClient(this.apiBase, this._token, this._fetch);
    }

    _emit(name, detail) {
      this.dispatchEvent(new CustomEvent(name, { detail: detail, bubbles: true, composed: true }));
    }

    _say(text) {
      this._status.textContent = text;
    }

    /** A failed call: say so, and tell the host page when the token needs replacing. */
    _failed(result) {
      var code = (result.data && result.data.error) || 'ERROR';
      if (result.status === 401) {
        this._say('Your session has ended. Reload to continue.');
        this._emit('piyapi-token-expired', {});
      } else if (result.status === 429) {
        this._say('Too many requests. Wait a moment and try again.');
      } else if (code === 'LEGAL_HOLD') {
        this._say('This memory cannot be deleted right now (legal hold).');
      } else {
        this._say((result.data && result.data.message) || 'Something went wrong. Try again.');
      }
      this._emit('piyapi-error', { status: result.status, code: code });
    }

    _start() {
      this._generation++;
      this._items = [];
      this._list.textContent = '';
      if (!this._token) {
        this._say('');
        return;
      }
      var gen = this._generation;
      var self = this;
      var client;
      try {
        client = this._client();
      } catch (err) {
        this._say(err.message);
        return;
      }
      this._say('Loading…');
      client
        .session()
        .then(function (result) {
          if (gen !== self._generation) {
            return;
          }
          if (!result.ok) {
            return self._failed(result);
          }
          self._rights = Array.isArray(result.data.rights) ? result.data.rights : [];
          self._download.hidden = self._rights.indexOf('read') < 0;
          self._forgetAll.hidden = self._rights.indexOf('forget') < 0;
          self._memorySwitch.hidden = self._rights.indexOf('control') < 0;
          self._showPolicy(result.data.policy);
          return self._load(false);
        })
        .catch(function () {
          self._say('Could not reach the memory service.');
        });
    }

    _onSearch(event) {
      event.preventDefault();
      this._query = this._search.value.trim();
      this._items = [];
      this._list.textContent = '';
      this._load(false);
    }

    _load(more) {
      if (!this._token || this._rights.indexOf('read') < 0) {
        this._say(this._token ? 'This view cannot list memories.' : '');
        return Promise.resolve();
      }
      var gen = this._generation;
      var self = this;
      var offset = more ? this._items.length : 0;
      this._say('Loading…');
      return this._client()
        .list({ q: this._query || undefined, offset: offset, limit: PAGE })
        .then(function (result) {
          if (gen !== self._generation) {
            return;
          }
          if (!result.ok) {
            return self._failed(result);
          }
          var memories = Array.isArray(result.data.memories) ? result.data.memories : [];
          self._total = Number(result.data.total) || 0;
          memories.forEach(function (m) {
            self._items.push(m);
            self._list.appendChild(self._row(m));
          });
          self._more.hidden = self._items.length >= self._total || memories.length === 0;
          self._say(
            self._items.length === 0
              ? self._query
                ? 'No memories match.'
                : 'Nothing is remembered about you.'
              : 'Showing ' + self._items.length + ' of ' + self._total + '.'
          );
        })
        .catch(function () {
          self._say('Could not reach the memory service.');
        });
    }

    _row(memory) {
      var self = this;
      var li = el('li');
      li.dataset.id = memory.id;
      var text = el('p', memory.content, { class: 'content' });
      var meta = el(
        'p',
        'Saved ' +
          formatDate(memory.created_at) +
          (memory.sensitive ? ' · Sensitive (personal or health information)' : ''),
        { class: 'meta' }
      );
      var actions = el('div', null, { class: 'actions' });
      var why = el('button', 'Why is this here?', { type: 'button', 'aria-expanded': 'false' });
      why.addEventListener('click', function () {
        self._toggleWhy(li, memory, why);
      });
      actions.appendChild(why);
      if (this._rights.indexOf('correct') >= 0) {
        var edit = el('button', 'Edit', { type: 'button' });
        edit.addEventListener('click', function () {
          self._edit(li, memory, text, actions);
        });
        actions.appendChild(edit);
      }
      if (this._rights.indexOf('forget') >= 0) {
        var forget = el('button', 'Forget', { type: 'button', class: 'danger' });
        forget.addEventListener('click', function () {
          self._confirmForget(li, memory, actions);
        });
        actions.appendChild(forget);
      }
      li.appendChild(text);
      li.appendChild(meta);
      li.appendChild(actions);
      return li;
    }

    _toggleWhy(li, memory, button) {
      var existing = li.querySelector('.why');
      if (existing) {
        existing.remove();
        button.setAttribute('aria-expanded', 'false');
        return;
      }
      var self = this;
      this._client()
        .why(memory.id)
        .then(function (result) {
          if (!result.ok) {
            return self._failed(result);
          }
          var d = result.data;
          var box = el('dl', null, { class: 'why' });
          var add = function (term, value) {
            if (value) {
              box.appendChild(el('dt', term));
              box.appendChild(el('dd', value));
            }
          };
          var links = Array.isArray(d.links) ? d.links : [];
          var count = function (relation) {
            return links.filter(function (l) {
              return l.relation === relation;
            }).length;
          };
          var plural = function (n, one, many) {
            return n + ' ' + (n === 1 ? one : many);
          };
          add('Saved', formatDate(d.created_at));
          add('About an event on', formatDate(d.event_time));
          add('Last changed', d.version > 1 ? formatDate(d.updated_at) : '');
          // "manual" is also the default source type when the app sent none, so it is not shown as a source.
          var sourceType = d.source && d.source.type !== 'manual' ? d.source.type : '';
          add(
            'Added by',
            (d.added_by && d.added_by.client) ||
              (d.source && (d.source.via || d.source.client)) ||
              sourceType ||
              ''
          );
          if (d.connector) {
            add('From', [d.connector.source, d.connector.title].filter(Boolean).join(': '));
            add('Link', d.connector.url);
          }
          if (d.document) {
            add('From the document', d.document.name || d.document.id);
          }
          if (d.conversation) {
            add('From a conversation', d.conversation.id);
          }
          if (d.derived_from) {
            add(
              d.derived_from.relation === 'part_of_document'
                ? 'Part of a longer memory'
                : 'Picked out of a longer memory',
              'Yes'
            );
          }
          add(
            'Replaced',
            count('supersedes') ? plural(count('supersedes'), 'older memory', 'older memories') : ''
          );
          add(
            'Replaced by',
            count('superseded_by')
              ? plural(count('superseded_by'), 'newer memory', 'newer memories')
              : ''
          );
          add(
            'Disagrees with',
            count('contradicts') ? plural(count('contradicts'), 'memory', 'memories') : ''
          );
          (Array.isArray(d.history) ? d.history.slice(0, 5) : []).forEach(function (h) {
            add('Until ' + formatDate(h.replaced_at) + ' it said', h.content);
          });
          if (d.usage) {
            add(
              'Used',
              d.usage.times_used > 0
                ? plural(d.usage.times_used, 'time', 'times') +
                    ' in answers or searches in the last ' +
                    d.usage.window_days +
                    ' days, last on ' +
                    formatDate(d.usage.last_used_at)
                : 'Not used in answers or searches in the last ' + d.usage.window_days + ' days'
            );
          }
          li.appendChild(box);
          button.setAttribute('aria-expanded', 'true');
        })
        .catch(function () {
          self._say('Could not reach the memory service.');
        });
    }

    _edit(li, memory, text, actions) {
      var self = this;
      var form = el('form');
      var id = 'edit-' + memory.id;
      form.appendChild(el('label', 'Correct this memory', { for: id, class: 'visually-hidden' }));
      var area = el('textarea', null, { id: id });
      area.value = memory.content;
      var buttons = el('div', null, { class: 'actions' });
      buttons.appendChild(el('button', 'Save', { type: 'submit' }));
      var cancel = el('button', 'Cancel', { type: 'button' });
      buttons.appendChild(cancel);
      // The old text was wrong: do not keep it in the history either.
      var eraseLabel = el('label', null);
      var erase = el('input', null, { type: 'checkbox' });
      eraseLabel.appendChild(erase);
      eraseLabel.appendChild(document.createTextNode(' Also erase the old version'));
      buttons.appendChild(eraseLabel);
      form.appendChild(area);
      form.appendChild(buttons);
      text.hidden = true;
      actions.hidden = true;
      li.insertBefore(form, text);
      area.focus();
      var close = function () {
        form.remove();
        text.hidden = false;
        actions.hidden = false;
      };
      cancel.addEventListener('click', close);
      form.addEventListener('submit', function (event) {
        event.preventDefault();
        var content = area.value.trim();
        if (!content || content === memory.content) {
          return close();
        }
        self._say('Saving…');
        self
          ._client()
          .correct(memory.id, content, erase.checked)
          .then(function (result) {
            if (!result.ok) {
              return self._failed(result);
            }
            memory.content = result.data.memory ? result.data.memory.content : content;
            text.textContent = memory.content;
            close();
            self._say(erase.checked ? 'Saved. The old version is erased.' : 'Saved.');
            self._emit('piyapi-corrected', { id: memory.id });
          })
          .catch(function () {
            self._say('Could not reach the memory service.');
          });
      });
    }

    _confirmForget(li, memory, actions) {
      var self = this;
      var confirm = el('div', null, {
        class: 'actions',
        role: 'group',
        'aria-label': 'Confirm forget',
      });
      var yes = el('button', 'Yes, forget it', { type: 'button', class: 'danger' });
      var no = el('button', 'Keep it', { type: 'button' });
      confirm.appendChild(yes);
      confirm.appendChild(no);
      actions.hidden = true;
      li.appendChild(confirm);
      yes.focus();
      no.addEventListener('click', function () {
        confirm.remove();
        actions.hidden = false;
      });
      yes.addEventListener('click', function () {
        self._say('Forgetting…');
        self
          ._client()
          .forget(memory.id)
          .then(function (result) {
            if (!result.ok) {
              confirm.remove();
              actions.hidden = false;
              return self._failed(result);
            }
            li.remove();
            self._items = self._items.filter(function (m) {
              return m.id !== memory.id;
            });
            self._total = Math.max(0, self._total - 1);
            self._say((result.data.erasure && result.data.erasure.message) || 'Forgotten.');
            self._emit('piyapi-forgotten', { id: memory.id });
          })
          .catch(function () {
            self._say('Could not reach the memory service.');
          });
      });
    }
  }

  /** Say what the app set: memory on or off, how long memories are kept, when forgotten text is erased. */
  PiyapiMemories.prototype._showPolicy = function (policy) {
    this._policyState = policy || null;
    if (!policy) {
      this._policy.textContent = '';
      return;
    }
    var parts = [
      policy.memory_mode === 'off' ? 'Memory is off: nothing new is remembered.' : 'Memory is on.',
      policy.retention_days
        ? 'Memories are kept for ' + policy.retention_days + ' days.'
        : 'Memories are kept until you forget them.',
      policy.permanent_erasure_after_days
        ? 'Forgotten memories are erased for good after ' +
          policy.permanent_erasure_after_days +
          ' days.'
        : '',
    ];
    this._policy.textContent = parts.filter(Boolean).join(' ');
    this._memorySwitch.textContent =
      policy.memory_mode === 'off' ? 'Turn memory on' : 'Turn memory off';
  };

  PiyapiMemories.prototype._toggleMemory = function () {
    var self = this;
    var next = this._policyState && this._policyState.memory_mode === 'off' ? 'on' : 'off';
    this._say(next === 'off' ? 'Turning memory off…' : 'Turning memory on…');
    return this._client()
      .setMemoryMode(next)
      .then(function (result) {
        if (!result.ok) {
          return self._failed(result);
        }
        self._showPolicy(result.data.policy);
        self._say(next === 'off' ? 'Memory is off.' : 'Memory is on.');
        self._emit('piyapi-memory-mode', { memory_mode: next });
      })
      .catch(function () {
        self._say('Could not reach the memory service.');
      });
  };

  /** Forget everything: preview the count, ask, then forget exactly what the preview listed. */
  PiyapiMemories.prototype._confirmForgetAll = function () {
    var self = this;
    this._say('Counting…');
    return this._client()
      .forgetPreview()
      .then(function (result) {
        if (!result.ok) {
          return self._failed(result);
        }
        var preview = result.data;
        if (!preview.will_delete) {
          self._say('Nothing to forget.');
          return;
        }
        var group = el('div', null, {
          class: 'actions',
          role: 'group',
          'aria-label': 'Confirm forget everything',
        });
        var yes = el(
          'button',
          'Yes, forget ' +
            preview.will_delete +
            (preview.will_delete === 1 ? ' memory' : ' memories'),
          { type: 'button', class: 'danger' }
        );
        var no = el('button', 'Keep them', { type: 'button' });
        group.appendChild(yes);
        group.appendChild(no);
        self._footer.hidden = true;
        self.shadowRoot.appendChild(group);
        yes.focus();
        self._say(
          preview.truncated
            ? 'This forgets the first ' +
                preview.will_delete +
                ' of ' +
                preview.match_count +
                '; run it again for the rest.'
            : ''
        );
        var close = function () {
          group.remove();
          self._footer.hidden = false;
        };
        no.addEventListener('click', function () {
          close();
          self._say('');
        });
        yes.addEventListener('click', function () {
          self._say('Forgetting…');
          self
            ._client()
            .forgetConfirm(preview.confirm_token)
            .then(function (done) {
              close();
              if (!done.ok) {
                return self._failed(done);
              }
              var kept = (done.data.kept || []).length;
              self._say(
                (done.data.erasure && done.data.erasure.message) ||
                  'Forgotten.' +
                    (kept ? ' ' + kept + ' could not be forgotten right now (legal hold).' : '')
              );
              self._emit('piyapi-forgotten-all', { count: (done.data.deleted || []).length });
              self._items = [];
              self._list.textContent = '';
              return self._load(false);
            })
            .catch(function () {
              close();
              self._say('Could not reach the memory service.');
            });
        });
      })
      .catch(function () {
        self._say('Could not reach the memory service.');
      });
  };

  PiyapiMemories.prototype._downloadAll = function () {
    var self = this;
    this._say('Preparing your data…');
    return this._client()
      .exportAll()
      .then(function (result) {
        if (!result.ok) {
          return self._failed(result);
        }
        var blob = new Blob([JSON.stringify(result.data, null, 2)], { type: 'application/json' });
        var url = URL.createObjectURL(blob);
        var link = el('a', null, {
          href: url,
          download: 'memories-' + new Date().toISOString().slice(0, 10) + '.json',
        });
        self.shadowRoot.appendChild(link);
        link.click();
        link.remove();
        setTimeout(function () {
          URL.revokeObjectURL(url);
        }, 1000);
        self._say(
          'Downloaded ' +
            result.data.count +
            ' memories' +
            (result.data.truncated ? ' (the newest; there are more than one file holds).' : '.')
        );
        self._emit('piyapi-exported', { count: result.data.count });
      })
      .catch(function () {
        self._say('Could not reach the memory service.');
      });
  };

  PiyapiMemories.styles = STYLES;
  PiyapiMemories.client = createClient;

  if (typeof window !== 'undefined') {
    window.PiyapiMemories = PiyapiMemories;
    if (window.customElements && !window.customElements.get('piyapi-memories')) {
      window.customElements.define('piyapi-memories', PiyapiMemories);
    }
  }
})();
