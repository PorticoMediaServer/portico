(() => {
  const initTabGroups = () => {
    const groups = document.querySelectorAll('[data-tab-group]');
    for (const group of groups) {
      const tabs = [...group.querySelectorAll('[role="tab"]')];
      const panels = [...group.querySelectorAll('[role="tabpanel"]')];
      if (!tabs.length || !panels.length) continue;

      const activate = (targetTab, moveFocus = false) => {
        const panelId = targetTab.getAttribute('aria-controls');
        for (const tab of tabs) {
          const active = tab === targetTab;
          tab.setAttribute('aria-selected', String(active));
          tab.tabIndex = active ? 0 : -1;
        }
        for (const panel of panels) {
          const match = panel.id === panelId;
          panel.hidden = !match;
          panel.toggleAttribute('data-active', match);
        }
        if (moveFocus) targetTab.focus();
      };

      const initial = tabs.find((tab) => tab.getAttribute('aria-selected') === 'true') ?? tabs[0];
      activate(initial, false);

      group.addEventListener('click', (event) => {
        const tab = event.target instanceof Element ? event.target.closest('[role="tab"]') : null;
        if (!tab || !group.contains(tab)) return;
        activate(tab, false);
      });

      group.addEventListener('keydown', (event) => {
        const current = event.target instanceof Element ? event.target.closest('[role="tab"]') : null;
        if (!current || !group.contains(current)) return;
        const idx = tabs.indexOf(current);
        if (idx === -1) return;

        let nextIdx = -1;
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIdx = (idx + 1) % tabs.length;
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIdx = (idx - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') nextIdx = 0;
        else if (event.key === 'End') nextIdx = tabs.length - 1;

        if (nextIdx !== -1) {
          event.preventDefault();
          activate(tabs[nextIdx], true);
        }
      });
    }
  };

  const initCopyButtons = () => {
    document.addEventListener('click', async (event) => {
      const button = event.target instanceof Element ? event.target.closest('[data-copy-target]') : null;
      if (!button) return;
      const container = button.closest('[data-tab-group]') ?? document;
      const activePanel = container.querySelector('[role="tabpanel"]:not([hidden])');
      const codeEl = activePanel?.querySelector('[data-copy-source]') ?? document.getElementById(button.getAttribute('data-copy-target') || '');
      const text = codeEl?.textContent?.trim();
      if (!text) return;

      const label = button.querySelector('[data-copy-label]') ?? button;
      const original = label.textContent;
      try {
        await navigator.clipboard.writeText(text);
        label.textContent = 'Copied';
        button.setAttribute('data-copied', 'true');
        window.setTimeout(() => {
          label.textContent = original;
          button.removeAttribute('data-copied');
        }, 1800);
      } catch {
        label.textContent = 'Select to copy';
        window.setTimeout(() => {
          label.textContent = original;
        }, 1800);
      }
    });
  };

  document.documentElement.classList.add('has-js');
  initTabGroups();
  initCopyButtons();
})();
