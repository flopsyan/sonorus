// Pagination and taps, inside the book's document because only it knows the laid-out text.
// The client calls `window.Reader` and hears back through `window.SonorusReader`, added by
// the Android app or by public/js/reading.js; without it the callbacks are skipped.

(function () {
  'use strict';

  var body = document.body;
  var page = 0;
  var pages = 1;

  // Until the first layout `pages` is 1, so turning a share into a page has to wait.
  var measured = false;

  // A share still to be landed on. It outlives relayouts because the client asks for the
  // stored place while the text is one column wide, which would always give page 0.
  var pending = null;

  // A page count against the fallback font is wrong: Ubuntu arrives after the text does.
  var fontsReady = false;
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(function () {
      fontsReady = true;
    });
    // A face that arrives late re-breaks the text without any resize.
    if (document.fonts.addEventListener) {
      document.fonts.addEventListener('loadingdone', function () {
        settle('fonts');
      });
    }
  } else {
    fontsReady = true;
  }

  function step() {
    // One page is the viewport, gap included - what the column rule in reader.css adds up to.
    // The body's width, not innerWidth: that one is rounded, and the slide drifted a bit per page.
    return body.getBoundingClientRect().width || window.innerWidth;
  }

  function measure() {
    // Up to where the text really reaches. body.scrollWidth shrank with the slide in quirks
    // mode (a chapter without a doctype) and the WebView did not always recompute it after
    // one, so a chapter measured on page p came out p pages short.
    var range = document.createRange();
    range.selectNodeContents(body);
    var right = range.getBoundingClientRect().right - body.getBoundingClientRect().left;
    pages = Math.max(1, Math.floor((right - 1) / step()) + 1);
    measured = true;
    if (page > pages - 1) page = pages - 1;
  }

  function pageOf(share) {
    return Math.max(0, Math.min(pages - 1, Math.round(share * (pages - 1))));
  }

  function draw(animated) {
    body.classList.toggle('sonorus-turning', !!animated);
    body.style.transform = 'translateX(' + -page * step() + 'px)';
  }

  function ratio() {
    return pages > 1 ? page / (pages - 1) : 0;
  }

  function report(reason) {
    if (!window.SonorusReader || !window.SonorusReader.onState) return;
    window.SonorusReader.onState(
      JSON.stringify({ page: page, pages: pages, ratio: ratio(), reason: reason || '' })
    );
  }

  // Set by the reader's own turn: a place the client asks for on entering must not undo it.
  var turned = false;

  /**
   * A pending share wins over the place on screen: the client asked for it, while the
   * place on screen is only where the previous layout left things. Measured two frames
   * on, because one is not always enough on a font that has just arrived.
   */
  function settle(reason) {
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        // Read when landing, not when asked: a turn or a place granted meanwhile is kept,
        // where a place read earlier put a chapter entered at its end back on page one.
        var was = ratio();
        measure();
        page = pageOf(pending !== null ? pending : was);
        // Kept while a face is still coming: its swap re-breaks the text, and a place
        // carried over as a rounded share can land a page off.
        if (!(document.fonts && document.fonts.status === 'loading')) pending = null;
        draw(false);
        report(reason);
      });
    });
  }

  function idOf(hash) {
    try {
      return decodeURIComponent(hash.slice(1));
    } catch (e) {
      return hash.slice(1);
    }
  }

  /** The page holding an element of this chapter, for a link to a footnote. */
  function goToAnchor(id) {
    var target = id && document.getElementById(id);
    if (!target || !measured) return;
    var left = target.getBoundingClientRect().left + page * step();
    pending = null;
    page = Math.max(0, Math.min(pages - 1, Math.floor(left / step())));
    draw(false);
    report('seek');
  }

  var Reader = {
    /** One page on. Answers false at the end, where the next chapter begins. */
    next: function () {
      // Unmeasured, `pages` is 1 and every tap would read as the end of the chapter.
      if (!measured) return true;
      if (page >= pages - 1) return false;
      pending = null;
      turned = true;
      page += 1;
      draw(true);
      report('turn');
      return true;
    },

    previous: function () {
      if (!measured) return true;
      if (page <= 0) return false;
      pending = null;
      turned = true;
      page -= 1;
      draw(true);
      report('turn');
      return true;
    },

    /** Before the first layout this is only remembered; the last share wins. */
    goToRatio: function (value) {
      var at = Math.max(0, Math.min(1, Number(value) || 0));
      // Remembered even when granted at once: the client sets place and font together, and
      // a relayout already on its way would otherwise put the old page back.
      pending = at;
      if (!measured) return;
      page = pageOf(at);
      draw(false);
      report('seek');
    },

    /** The last page, which is where a chapter entered backwards begins. */
    goToEnd: function () {
      pending = 1;
      if (!measured) return;
      page = pages - 1;
      draw(false);
      report('seek');
    },

    /** Where a chapter opens. Ignored once the reader has turned a page in it. */
    enter: function (value) {
      if (!turned) Reader.goToRatio(value);
    },

    enterAtEnd: function () {
      if (!turned) Reader.goToEnd();
    },

    style: function (values) {
      var root = document.documentElement;
      var names = {
        ink: '--reader-ink',
        bg: '--reader-bg',
        dim: '--reader-dim',
        accent: '--reader-accent',
        font: '--reader-font',
        size: '--reader-size',
        leading: '--reader-leading',
        padV: '--reader-pad-v',
        padH: '--reader-pad-h',
      };
      Object.keys(values || {}).forEach(function (key) {
        if (names[key]) root.style.setProperty(names[key], values[key]);
      });
      // The text is re-broken, so the place is kept as a share, not a page number.
      settle('style');
    },

    /** The page of the whole book, which only the client can count: this is one chapter. */
    footer: function (text) {
      var el = document.getElementById('sonorus-foot');
      if (!el) {
        el = document.createElement('div');
        el.id = 'sonorus-foot';
        // Not in <body>: a fixed child of the transformed body would slide with the pages.
        document.documentElement.appendChild(el);
      }
      el.textContent = text == null ? '' : String(text);
    },

    state: function () {
      return JSON.stringify({ page: page, pages: pages, ratio: ratio() });
    },

    /**
     * Synchronous, because a view that is not drawn gets no animation frames. `fonts` false
     * means the count used the fallback typeface and is not worth keeping.
     */
    measureNow: function () {
      measure();
      return JSON.stringify({
        page: page,
        pages: pages,
        ratio: ratio(),
        fonts: fontsReady,
      });
    },

    /** How much text this chapter holds, for the estimate of a page number. */
    characters: function () {
      return (body.innerText || body.textContent || '').length;
    },
  };

  // Left third back, right third on, the middle for the controls.
  document.addEventListener(
    'click',
    function (event) {
      var link = event.target.closest && event.target.closest('a[href]');
      if (link) {
        event.preventDefault();
        var same = link.origin === location.origin;
        // Inside this chapter, also when written as `this-file.xhtml#note`: the client only
        // knows documents and would open this one at its start.
        if (same && link.hash && link.pathname === location.pathname) goToAnchor(idOf(link.hash));
        else if (window.SonorusReader && window.SonorusReader.onLink) {
          // Resolved, so `../Text/x.xhtml` reaches the client as the path it can look up.
          window.SonorusReader.onLink(same ? link.pathname + link.hash : link.getAttribute('href'));
        }
        return;
      }
      var third = window.innerWidth / 3;
      if (event.clientX < third) {
        if (!Reader.previous() && window.SonorusReader && window.SonorusReader.onEdge) {
          window.SonorusReader.onEdge('start');
        }
      } else if (event.clientX > window.innerWidth - third) {
        if (!Reader.next() && window.SonorusReader && window.SonorusReader.onEdge) {
          window.SonorusReader.onEdge('end');
        }
      } else if (window.SonorusReader && window.SonorusReader.onTap) {
        window.SonorusReader.onTap();
      }
    },
    true
  );

  // A vertical drag is ignored: nothing here scrolls. The host must not claim horizontal
  // drags while a book is open, or they open its navigation drawer instead.
  var startX = 0;
  var startY = 0;
  // A second finger (a thumb resting on the edge) would be measured against the first.
  var single = false;
  document.addEventListener('touchstart', function (e) {
    single = e.touches.length === 1;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
  }, { passive: true });

  document.addEventListener('touchend', function (e) {
    if (!single) return;
    single = false;
    var touch = e.changedTouches[0];
    var dx = touch.clientX - startX;
    var dy = touch.clientY - startY;
    if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy)) return;
    if (dx < 0) {
      if (!Reader.next() && window.SonorusReader && window.SonorusReader.onEdge) {
        window.SonorusReader.onEdge('end');
      }
    } else if (!Reader.previous() && window.SonorusReader && window.SonorusReader.onEdge) {
      window.SonorusReader.onEdge('start');
    }
  }, { passive: true });

  window.addEventListener('resize', function () {
    settle('resize');
  });

  window.Reader = Reader;

  // Ready is reported once the text has been broken, not once the DOM is
  // parsed: a client that asked for the page count in between would get 1.
  function ready() {
    settle('ready');
  }

  if (document.readyState === 'complete') ready();
  else window.addEventListener('load', ready);
})();
