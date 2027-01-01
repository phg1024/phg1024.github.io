// The interface language: what the inline script in base.njk cannot do before the page exists.
// That script has already set <html data-ui="en|zh"> (and CSS shows the matching strings); this
// one marks the language switch, applies a change, and swaps the few strings that live in
// attributes or <option>s, where the two-span pattern cannot go.
(function () {
    var root = document.documentElement;
    var buttons = Array.prototype.slice.call(document.querySelectorAll('.lang-switch__btn'));
    var pageIsChinese = root.lang.indexOf('zh') === 0;
    var swapped = ['aria-label', 'alt', 'title', 'placeholder'];

    // Attributes: data-zh-<name> holds the Chinese; the English is kept in data-en-<name>.
    function applyAttributes(lang) {
        swapped.forEach(function (name) {
            document.querySelectorAll('[data-zh-' + name + ']').forEach(function (el) {
                if (!el.hasAttribute('data-en-' + name)) el.setAttribute('data-en-' + name, el.getAttribute(name) || '');
                el.setAttribute(name, el.getAttribute('data-' + lang + '-' + name) || el.getAttribute('data-en-' + name));
            });
        });
        document.querySelectorAll('option[data-zh]').forEach(function (el) {
            if (!el.hasAttribute('data-en')) el.setAttribute('data-en', el.textContent);
            el.textContent = el.getAttribute('data-' + lang) || el.getAttribute('data-en');
        });
    }

    function remember(lang) {
        try { localStorage.setItem('site-lang', lang); } catch (e) {}
    }

    var current = root.getAttribute('data-ui') === 'zh' ? 'zh' : 'en';
    buttons.forEach(function (b) { b.setAttribute('aria-pressed', b.getAttribute('data-lang') === current ? 'true' : 'false'); });
    applyAttributes(current);

    // The switch. On a post that exists in both languages the other language is another page;
    // everywhere else the strings are already here, and the page reloads to show them (the tab
    // title and the font for Chinese are set while a page loads).
    buttons.forEach(function (b) {
        b.addEventListener('click', function () {
            var lang = b.getAttribute('data-lang') === 'zh' ? 'zh' : 'en';
            if (lang === current) return;
            remember(lang);
            var alt = root.getAttribute('data-alt');
            if (alt) { location.href = alt; return; }
            if (pageIsChinese) return;   // a post written only in Chinese stays Chinese
            location.reload();
        });
    });

    // The "中文" / "English" link under a post's title is a choice of language too.
    document.addEventListener('click', function (event) {
        var link = event.target.closest && event.target.closest('a[data-set-lang]');
        if (link) remember(link.getAttribute('data-set-lang'));
    });
})();
