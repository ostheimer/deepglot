/**
 * Deepglot dynamic-content translator.
 *
 * The server-side output-buffer pass (HtmlTranslator) translates the initial,
 * crawlable HTML. This script is progressive enhancement: it watches the DOM
 * for content added or changed AFTER load — AJAX results, infinite scroll,
 * cart drawers, SPA widgets — and translates only those nodes through a
 * same-origin WordPress REST proxy, so the Deepglot API key never reaches the
 * browser.
 *
 * SEO is unaffected: search engines receive the fully server-translated page
 * and rarely run this script; it only enhances live human interaction.
 *
 * Config arrives via wp_localize_script as `window.deepglotDynamic`. The skip
 * rules and translatable-attribute whitelist come from PHP (TranslationRules)
 * so this file hard-codes no tag/attribute list. Source text is sent untrimmed
 * so cache keys match the server pass (which caches raw DOMText values).
 */
(function () {
  'use strict';

  var cfg = window.deepglotDynamic;
  if (!cfg || !cfg.endpoint || !cfg.langTo || cfg.langTo === cfg.langFrom) {
    return;
  }

  function toSet(list) {
    var set = Object.create(null);
    (list || []).forEach(function (item) { set[String(item).toLowerCase()] = true; });
    return set;
  }

  // Text content is skipped inside these tags; attribute copy uses a narrower
  // set (e.g. a <textarea> placeholder IS translated even though its text is not).
  var skipTags = toSet(cfg.skipTags);
  var attrSkipTags = toSet(cfg.attrSkipTags || ['script', 'style', 'noscript', 'template']);

  var noTranslateAttr = cfg.noTranslateAttr || 'data-deepglot-no-translate';
  var minLength = cfg.minLength || 2;
  var batchSize = cfg.batchSize || 200;
  var maxUrls = cfg.maxUrls || 200;
  var maxTextLength = cfg.maxTextLength || 5000;

  // Element/attribute copy (alt, aria-label, placeholder, option labels, …) so
  // SPA-injected elements that carry only such an attribute still get localized.
  var attrMap = cfg.attrMap || {};
  var genericAttrs = attrMap['*'] || [];
  var inputValueTypes = toSet(cfg.inputValueTypes);

  var classSelectors = [];
  var idSelectors = [];
  (cfg.excludeSelectors || []).forEach(function (selector) {
    selector = String(selector);
    if (selector.charAt(0) === '.' && selector.length > 1) {
      classSelectors.push(selector.slice(1));
    } else if (selector.charAt(0) === '#' && selector.length > 1) {
      idSelectors.push(selector.slice(1));
    }
  });

  // Mirrors TranslationRules::NUMERIC_PUNCT_PATTERN.
  var NUMERIC_PUNCT = /^[\d\s\p{P}\p{S}]+$/u;

  var translated = Object.create(null); // raw source -> translation
  var inflight = Object.create(null);    // raw source -> awaiting response
  var localizedUrls = Object.create(null); // raw href -> localized href
  var inflightUrls = Object.create(null);  // raw href -> awaiting response
  var processedNodes = new WeakMap();     // text node -> raw value last written
  var processedAttrs = new WeakMap();     // element -> { attrName: raw value last written }
  var processedLinks = new WeakMap();     // link element -> href last written
  var pendingNodes = [];                  // {node, key}
  var pendingAttrs = [];                  // {el, attr, key}
  var pendingLinks = [];                  // {el, key}
  var flushTimer = null;
  var observer = null;
  // Set once the proxy reports the monthly word quota is exhausted (HTTP 402
  // upstream). We keep applying anything already cached but stop sending new
  // strings for the rest of the session, so a capped site does not hammer the
  // endpoint on every mutation (issue #148).
  var quotaExhausted = false;
  // A SaaS 429 is transient rather than session-fatal. Keep later mutations
  // queued until the bounded server-provided window elapses; do not schedule
  // an automatic visitor-facing retry loop for the failed batch.
  var rateLimitedUntil = 0;
  var rateLimitWakeTimer = null;

  var observedAttrs = Object.create(null);
  Object.keys(attrMap).forEach(function (tag) {
    (attrMap[tag] || []).forEach(function (attr) { observedAttrs[attr] = true; });
  });
  if (Object.keys(inputValueTypes).length > 0) observedAttrs.value = true;
  observedAttrs.href = true;

  var OBSERVE = { childList: true, subtree: true, characterData: true };
  var attributeFilter = Object.keys(observedAttrs);
  if (attributeFilter.length > 0) {
    OBSERVE.attributes = true;
    OBSERVE.attributeFilter = attributeFilter;
  }

  // A repaired source without a matching translation must not become
  // new work when an existing widget is scanned or its nodes are moved.
  var stockOnly = Object.create(null);
  var protectedKeys = document.documentElement && document.documentElement.getAttribute('data-deepglot-stock-only');
  if (protectedKeys) {
    try {
      JSON.parse(protectedKeys).forEach(function (text) { stockOnly[text.trim()] = true; });
    } catch {
      return; // Cannot safely determine which dynamic texts are eligible.
    }
  }

  function translatable(trimmed) {
    if (stockOnly[trimmed]) return false;
    return trimmed.length >= minLength &&
      trimmed.length <= maxTextLength &&
      !NUMERIC_PUNCT.test(trimmed);
  }

  /**
   * True when the node or any ancestor opts out of translation. `skipSet` is
   * SKIP_TAGS for text nodes and the narrower ATTR_SKIP_ANCESTORS for
   * attributes. `translate="no"` on the document root is ignored: the server
   * pass stamps `<html translate="no">` to block browser auto-translation, and
   * honoring it here would suppress every dynamic node on translated pages.
   */
  function isExcluded(el, skipSet) {
    var contentEditableDecided = false;
    while (el && el.nodeType === 1) {
      var tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (skipSet[tag]) return true;
      if (!contentEditableDecided && el.hasAttribute('contenteditable')) {
        var editable = (el.getAttribute('contenteditable') || '').toLowerCase();
        if (editable === '' || editable === 'true' || editable === 'plaintext-only') return true;
        if (editable === 'false') contentEditableDecided = true;
      }
      if (el.hasAttribute(noTranslateAttr)) return true;
      var translate = el.getAttribute('translate');
      if (translate && translate.toLowerCase() === 'no' && tag !== 'html') return true;
      if (idSelectors.length && el.id && idSelectors.indexOf(el.id) !== -1) return true;
      if (classSelectors.length && el.classList) {
        for (var i = 0; i < classSelectors.length; i++) {
          if (el.classList.contains(classSelectors[i])) return true;
        }
      }
      el = el.parentNode;
    }
    return false;
  }

  function excludedText(el) { return isExcluded(el, skipTags); }
  function excludedAttr(el) { return isExcluded(el, attrSkipTags); }

  function consider(node) {
    if (!node || node.nodeType !== 3 || node.data == null) return;
    var raw = node.data;
    if (processedNodes.get(node) === raw) return; // already showing our translation
    if (!translatable(raw.trim())) return;
    if (excludedText(node.parentNode)) return;
    pendingNodes.push({ node: node, key: raw });
  }

  function attrSeen(el, attr, raw) {
    var seen = processedAttrs.get(el);
    return !!(seen && seen[attr] === raw);
  }

  function markAttr(el, attr, raw) {
    var seen = processedAttrs.get(el);
    if (!seen) { seen = Object.create(null); processedAttrs.set(el, seen); }
    seen[attr] = raw;
  }

  function considerAttr(el, attr) {
    if (!el.hasAttribute(attr)) return;
    var raw = el.getAttribute(attr) || '';
    if (attrSeen(el, attr, raw)) return;
    if (!translatable(raw.trim())) return;
    pendingAttrs.push({ el: el, attr: attr, key: raw });
  }

  function considerInputValue(el) {
    var raw = el.value == null ? '' : String(el.value);
    if (attrSeen(el, 'value', raw)) return;
    if (!translatable(raw.trim())) return;
    pendingAttrs.push({ el: el, attr: 'value', key: raw, prop: true });
  }

  function considerLink(el) {
    if (!el || el.nodeType !== 1 || (el.tagName || '').toLowerCase() !== 'a') return;
    if (!el.hasAttribute('href') || excludedAttr(el)) return;
    var raw = el.getAttribute('href') || '';
    if (raw === '' || processedLinks.get(el) === raw) return;
    pendingLinks.push({ el: el, key: raw });
  }

  function considerElementAttrs(el) {
    if (!el || el.nodeType !== 1) return;
    var tag = el.tagName ? el.tagName.toLowerCase() : '';
    var tagAttrs = attrMap[tag] || [];
    if (!genericAttrs.length && !tagAttrs.length && tag !== 'input') return;
    var seenAttrs = Object.create(null);
    var attrs = genericAttrs.concat(tagAttrs);
    var carriesConfiguredAttr = false;
    for (var i = 0; i < attrs.length; i++) {
      if (seenAttrs[attrs[i]]) continue;
      seenAttrs[attrs[i]] = true;
      if (el.hasAttribute(attrs[i])) carriesConfiguredAttr = true;
    }
    var inputValueIsVisible = false;
    if (tag === 'input') {
      var inputType = (el.getAttribute('type') || el.type || '').toLowerCase();
      inputValueIsVisible = !!inputValueTypes[inputType];
    }
    if (!carriesConfiguredAttr && !inputValueIsVisible) return;
    if (excludedAttr(el)) return;
    for (var attrIndex = 0; attrIndex < attrs.length; attrIndex++) {
      if (!el.hasAttribute(attrs[attrIndex])) continue;
      considerAttr(el, attrs[attrIndex]);
    }
    // <input value> is UI copy only for button-like types.
    if (inputValueIsVisible) considerInputValue(el);
  }

  function pendingNodeIsCurrent(item) {
    return item.node.parentNode &&
      item.node.data === item.key &&
      !excludedText(item.node.parentNode);
  }

  function pendingAttrValue(item) {
    if (item.prop) return item.el.value == null ? '' : String(item.el.value);
    if (!item.el.hasAttribute(item.attr)) return null;
    return item.el.getAttribute(item.attr) || '';
  }

  function pendingAttrIsCurrent(item) {
    return !excludedAttr(item.el) && pendingAttrValue(item) === item.key;
  }

  function pendingLinkIsCurrent(item) {
    return item.el.parentNode &&
      item.el.getAttribute('href') === item.key &&
      !excludedAttr(item.el);
  }

  /** Collect translatable text nodes + attributes inside a fresh subtree. */
  function walk(root) {
    if (!root) return;
    if (root.nodeType === 3) { consider(root); return; }
    if (root.nodeType !== 1) return;
    // Text and attribute exclusion differ (textarea), so gate them separately.
    if (!excludedText(root)) {
      var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      var node;
      while ((node = walker.nextNode())) consider(node);
    }
    considerElementAttrs(root);
    considerLink(root);
    var elements = root.querySelectorAll('*');
    for (var i = 0; i < elements.length; i++) {
      considerElementAttrs(elements[i]);
      considerLink(elements[i]);
    }
  }

  function scheduleFlush() {
    if (flushTimer === null) {
      flushTimer = window.setTimeout(flush, 200);
    }
  }

  function scheduleRateLimitWake() {
    if (rateLimitWakeTimer !== null || Date.now() >= rateLimitedUntil) return;
    rateLimitWakeTimer = window.setTimeout(function () {
      rateLimitWakeTimer = null;
      if (Date.now() < rateLimitedUntil) {
        scheduleRateLimitWake();
      } else {
        // Resume queued *new* mutations once. The batch that received 429 was
        // already finalized as source text and is not looped automatically.
        scheduleFlush();
      }
    }, Math.max(1, rateLimitedUntil - Date.now()));
  }

  /** Write every pending node/attribute whose translation is already known. */
  function applyPending() {
    if (!pendingNodes.length && !pendingAttrs.length && !pendingLinks.length) return;
    if (observer) observer.disconnect();

    var remainingNodes = [];
    for (var i = 0; i < pendingNodes.length; i++) {
      var item = pendingNodes[i];
      if (!pendingNodeIsCurrent(item)) continue;
      var value = translated[item.key];
      if (value == null) { remainingNodes.push(item); continue; }
      item.node.data = value;
      processedNodes.set(item.node, value);
    }
    pendingNodes = remainingNodes;

    var remainingAttrs = [];
    for (var j = 0; j < pendingAttrs.length; j++) {
      var attrItem = pendingAttrs[j];
      if (!pendingAttrIsCurrent(attrItem)) continue;
      var attrValue = translated[attrItem.key];
      if (attrValue == null) { remainingAttrs.push(attrItem); continue; }
      if (attrItem.prop) {
        attrItem.el.value = attrValue;
        markAttr(attrItem.el, attrItem.attr, attrValue);
        continue;
      }
      attrItem.el.setAttribute(attrItem.attr, attrValue);
      markAttr(attrItem.el, attrItem.attr, attrValue);
    }
    pendingAttrs = remainingAttrs;

    var remainingLinks = [];
    for (var k = 0; k < pendingLinks.length; k++) {
      var linkItem = pendingLinks[k];
      if (!pendingLinkIsCurrent(linkItem)) continue;
      var href = localizedUrls[linkItem.key];
      if (href == null) { remainingLinks.push(linkItem); continue; }
      linkItem.el.setAttribute('href', href);
      processedLinks.set(linkItem.el, href);
    }
    pendingLinks = remainingLinks;

    if (observer && document.body) observer.observe(document.body, OBSERVE);
  }

  function flush() {
    flushTimer = null;
    applyPending();

    var need = [];
    var seen = Object.create(null);
    var urlNeed = [];
    var seenUrls = Object.create(null);
    function addNeed(text) {
      if (translated[text] != null || inflight[text] || seen[text]) return;
      seen[text] = true;
      need.push(text);
    }
    function addUrlNeed(url) {
      if (localizedUrls[url] != null || inflightUrls[url] || seenUrls[url]) return;
      seenUrls[url] = true;
      urlNeed.push(url);
    }
    for (var i = 0; i < pendingNodes.length; i++) addNeed(pendingNodes[i].key);
    for (var j = 0; j < pendingAttrs.length; j++) addNeed(pendingAttrs[j].key);
    for (var k = 0; k < pendingLinks.length; k++) addUrlNeed(pendingLinks[k].key);

    // Retry-After throttles only provider-backed text. Local URL routing does
    // not consume provider quota, so it remains available while text waits.
    if (Date.now() < rateLimitedUntil) {
      scheduleRateLimitWake();
      need = [];
    }

    if ((!need.length && !urlNeed.length) || (quotaExhausted && !urlNeed.length)) return;

    if (quotaExhausted) need = [];
    var batchCount = Math.max(
      Math.ceil(need.length / batchSize),
      Math.ceil(urlNeed.length / maxUrls)
    );
    for (var batch = 0; batch < batchCount; batch++) {
      var chunk = need.slice(batch * batchSize, (batch + 1) * batchSize);
      var urlChunk = urlNeed.slice(batch * maxUrls, (batch + 1) * maxUrls);
      chunk.forEach(function (text) { inflight[text] = true; });
      urlChunk.forEach(function (url) { inflightUrls[url] = true; });
      request(chunk, urlChunk);
    }
  }

  /** Record real translations; map anything not returned to itself (no-op). */
  function ingest(texts, data) {
    if (data && data.quota_exhausted) quotaExhausted = true;
    if (data && data.retry_after != null) {
      var retryAfter = parseInt(data.retry_after, 10);
      if (isFinite(retryAfter) && retryAfter > 0) {
        rateLimitedUntil = Math.max(
          rateLimitedUntil,
          Date.now() + Math.min(retryAfter, 3600) * 1000
        );
        scheduleRateLimitWake();
      }
    }
    var handled = Object.create(null);
    if (data && Array.isArray(data.from_words) && Array.isArray(data.to_words)) {
      for (var i = 0; i < data.from_words.length; i++) {
        var from = data.from_words[i];
        var to = data.to_words[i];
        if (typeof from === 'string' && typeof to === 'string') {
          // Match the server pass while retaining the raw lookup key.
          translated[from] = to.trim()
            ? from.match(/^\s*/)[0] + to.trim() + from.match(/\s*$/)[0]
            : from;
          handled[from] = true;
        }
      }
    }
    texts.forEach(function (text) { if (!handled[text]) translated[text] = text; });
  }

  function ingestUrls(urls, data) {
    var handled = Object.create(null);
    if (data && Array.isArray(data.from_urls) && Array.isArray(data.to_urls)) {
      for (var i = 0; i < data.from_urls.length; i++) {
        var from = data.from_urls[i];
        var to = data.to_urls[i];
        if (typeof from === 'string' && typeof to === 'string') {
          localizedUrls[from] = to;
          handled[from] = true;
        }
      }
    }
    urls.forEach(function (url) { if (!handled[url]) localizedUrls[url] = url; });
  }

  function finalize(texts, urls) {
    texts.forEach(function (text) { delete inflight[text]; });
    urls.forEach(function (url) { delete inflightUrls[url]; });
    applyPending();
  }

  function request(texts, urls) { send(texts, urls, false); }

  function send(texts, urls, withoutNonce) {
    var headers = { 'Content-Type': 'application/json' };
    if (!withoutNonce && cfg.nonce) headers['X-WP-Nonce'] = cfg.nonce;
    if (!withoutNonce && cfg.quotaTicket) headers['X-Deepglot-Quota-Ticket'] = cfg.quotaTicket;

    fetch(cfg.endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: headers,
      body: JSON.stringify({ texts: texts, urls: urls, lang_to: cfg.langTo })
    }).then(function (response) {
      // A stale full-page-cache nonce is rejected by WP core (403) before our
      // cache-only fallback runs; retry once WITHOUT the nonce to reach it.
      if (response && response.status === 403 && !withoutNonce) {
        send(texts, urls, true);
        return null;
      }
      if (!response || !response.ok) {
        ingest(texts, null);
        ingestUrls(urls, null);
        finalize(texts, urls);
        return null;
      }
      return response.json().then(function (data) {
        ingest(texts, data || {});
        ingestUrls(urls, data || {});
        finalize(texts, urls);
      }).catch(function () {
        ingest(texts, null);
        ingestUrls(urls, null);
        finalize(texts, urls);
      });
    }).catch(function () {
      // Fail open: drop these strings (mark as no-op) so they are not resent.
      ingest(texts, null);
      ingestUrls(urls, null);
      finalize(texts, urls);
    });
  }

  function onMutations(mutations) {
    for (var i = 0; i < mutations.length; i++) {
      var mutation = mutations[i];
      if (mutation.type === 'characterData') {
        consider(mutation.target);
      } else if (mutation.type === 'attributes') {
        considerElementAttrs(mutation.target);
        considerLink(mutation.target);
      } else if (mutation.addedNodes) {
        for (var j = 0; j < mutation.addedNodes.length; j++) {
          walk(mutation.addedNodes[j]);
        }
      }
    }
    if (pendingNodes.length || pendingAttrs.length || pendingLinks.length) scheduleFlush();
  }

  /**
   * The normal initial page is already handled by the server-side pass.
   * Some opt-in widgets, however, render before this footer script starts;
   * scan only their explicitly configured roots once before observing changes.
   */
  function scanConfiguredInitialDynamicRoots() {
    var selectors = cfg.initialDynamicSelectors || [];

    for (var i = 0; i < selectors.length; i++) {
      var selector = selectors[i];
      if (typeof selector !== 'string' || selector === '') continue;

      var roots;
      try {
        roots = document.querySelectorAll(selector);
      } catch {
        continue;
      }

      for (var j = 0; j < roots.length; j++) walk(roots[j]);
    }

    if (pendingNodes.length || pendingAttrs.length || pendingLinks.length) scheduleFlush();
  }

  function start() {
    if (!document.body) return;
    scanConfiguredInitialDynamicRoots();
    // The initial DOM is already server-translated — only watch for changes
    // after the configured pre-existing widget roots above.
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, OBSERVE);
  }

  // This script loads in the footer, so document.body already exists: start
  // immediately to catch content injected before DOMContentLoaded. Only defer
  // when (unusually) the body is not yet present.
  if (document.body) {
    start();
  } else {
    document.addEventListener('DOMContentLoaded', start);
  }
})();
