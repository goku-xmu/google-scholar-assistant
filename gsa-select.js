/* =========================================================
   谷歌学术助手 · 自定义下拉组件（popup 与页面注入界面共用）
   - enhance(select)：把原生 <select> 包装为自定义下拉。原生 select 仍保留在 DOM 中（隐藏），
     选择结果写回 select.value 并派发 change/input 事件，因此原有读取 .value、监听 change 的代码无需改动。
     脚本中直接赋值 select.value / selectedIndex、或重新填充 <option> 时，显示会自动同步。
   - enhanceCombo(input)：把 <input list="..."> + <datalist> 改为自定义联想列表（不再弹系统提示）。
   菜单挂在 document.body 上（避免被带 transform/overflow 的父元素裁剪），按可用空间向下或向上展开。
   ========================================================= */
(function () {
  if (window.gsaSelect) return;

  const SEARCH_THRESHOLD = 12; // 选项多于此数时显示搜索框
  let active = null; // 当前打开的菜单 { menu, close }

  function closeActive() {
    if (active) active.close();
  }

  function stopBubble(event) {
    // 阻止菜单内的点击冒泡到 document，避免触发外层面板“点击外部即关闭”的逻辑
    event.stopPropagation();
  }

  function positionMenu(menu, anchor) {
    const rect = anchor.getBoundingClientRect();
    const gap = 4;
    const viewportH = window.innerHeight;
    const below = viewportH - rect.bottom - gap - 8;
    const above = rect.top - gap - 8;
    const placeAbove = below < 180 && above > below;
    const maxH = Math.max(120, Math.min(300, placeAbove ? above : below));
    menu.style.minWidth = `${Math.round(rect.width)}px`;
    menu.style.maxHeight = `${Math.round(maxH)}px`;
    const left = Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8);
    menu.style.left = `${Math.max(8, Math.round(left))}px`;
    const top = placeAbove ? rect.top - gap - Math.min(menu.offsetHeight, maxH) : rect.bottom + gap;
    menu.style.top = `${Math.round(top)}px`;
    menu.classList.toggle('is-above', placeAbove);
  }

  // 通用菜单：items = [{ value, label, muted, selected }]
  function openMenu(anchor, items, { onChoose, onClose, searchable, emptyText, initialQuery = '' } = {}) {
    closeActive();

    const menu = document.createElement('div');
    menu.className = 'gsa-sel-menu';
    menu.setAttribute('role', 'listbox');
    menu.addEventListener('click', stopBubble);
    menu.addEventListener('mousedown', (event) => {
      event.stopPropagation();
      if (event.target.closest('.gsa-sel-option')) event.preventDefault(); // 保持焦点在触发器/输入框
    });

    let search = null;
    if (searchable) {
      search = document.createElement('input');
      search.type = 'text';
      search.className = 'gsa-sel-search';
      search.placeholder = '搜索…';
      menu.appendChild(search);
    }

    const list = document.createElement('div');
    list.className = 'gsa-sel-list';
    menu.appendChild(list);

    let visible = [];
    let activeIndex = -1;

    const render = (query) => {
      const q = String(query || '').trim().toLowerCase();
      list.innerHTML = '';
      visible = items.filter(item => !q || item.label.toLowerCase().includes(q));
      if (visible.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'gsa-sel-empty';
        empty.textContent = emptyText || '没有匹配的选项';
        list.appendChild(empty);
      }
      visible.forEach((item, index) => {
        const el = document.createElement('div');
        el.className = 'gsa-sel-option';
        if (item.selected) el.classList.add('is-selected');
        if (item.muted) el.classList.add('is-muted');
        el.setAttribute('role', 'option');
        el.setAttribute('aria-selected', item.selected ? 'true' : 'false');
        el.textContent = item.label;
        el.addEventListener('mouseenter', () => setActive(index, false));
        el.addEventListener('click', () => choose(index));
        list.appendChild(el);
      });
      const selectedIndex = visible.findIndex(item => item.selected);
      setActive(selectedIndex >= 0 && !q ? selectedIndex : (visible.length ? 0 : -1), true);
    };

    const setActive = (index, scroll) => {
      activeIndex = index;
      Array.from(list.children).forEach((el, i) => el.classList.toggle('is-active', i === index));
      if (scroll && index >= 0) list.children[index]?.scrollIntoView({ block: 'nearest' });
    };

    const choose = (index) => {
      const item = visible[index];
      if (!item) return;
      close();
      onChoose && onChoose(item);
    };

    const onKey = (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (!visible.length) return;
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        setActive((activeIndex + delta + visible.length) % visible.length, true);
      } else if (event.key === 'Enter') {
        if (activeIndex >= 0) {
          event.preventDefault();
          choose(activeIndex);
        }
      } else if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'Tab') {
        close();
      }
    };

    const onOutside = (event) => {
      if (!menu.contains(event.target) && !anchor.contains(event.target)) close();
    };
    const onScroll = (event) => {
      if (!menu.contains(event.target)) close();
    };
    // 窗口尺寸变化时跟随触发器重新定位
    const onResize = () => positionMenu(menu, anchor);

    function close() {
      if (!menu.isConnected) return;
      menu.remove();
      document.removeEventListener('mousedown', onOutside, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      if (active && active.menu === menu) active = null;
      onClose && onClose();
    }

    render(initialQuery);
    document.body.appendChild(menu);
    positionMenu(menu, anchor);
    document.addEventListener('mousedown', onOutside, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    if (search) {
      search.addEventListener('input', () => {
        render(search.value);
        positionMenu(menu, anchor);
      });
      setTimeout(() => search.focus(), 0);
    }

    active = {
      menu,
      close,
      update(newItems, query) {
        items = newItems;
        render(query);
        positionMenu(menu, anchor);
      }
    };
    return active;
  }

  // 拦截脚本对 value / selectedIndex 的赋值，赋值后调用 sync 刷新显示
  function patchSelectValue(select, sync) {
    ['value', 'selectedIndex'].forEach((prop) => {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, prop);
      Object.defineProperty(select, prop, {
        configurable: true,
        get() {
          return descriptor.get.call(this);
        },
        set(v) {
          descriptor.set.call(this, v);
          sync();
        }
      });
    });
    new MutationObserver(sync).observe(select, { childList: true, subtree: true, attributes: true, characterData: true });
    select.addEventListener('change', sync);
  }

  // ---------- select 的输入框形态（data-gsa-combo）：外观与联想输入框一致，可直接输入筛选 ----------
  function enhanceSelectAsInput(select) {
    const wrap = document.createElement('div');
    wrap.className = 'gsa-sel gsa-sel-combo';
    if (select.id) wrap.dataset.for = select.id;

    const placeholderOption = Array.from(select.options).find(option => option.value === '');
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'gsa-combo-input';
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('role', 'combobox');
    input.placeholder = select.dataset.placeholder || (placeholderOption ? placeholderOption.text : '');

    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);
    wrap.appendChild(input);
    select.classList.add('gsa-sel-native');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');

    const selectedLabel = () => {
      const option = select.options[select.selectedIndex];
      return option && option.value !== '' ? option.text : '';
    };
    const sync = () => {
      if (document.activeElement !== input) input.value = selectedLabel();
      input.disabled = select.disabled;
    };
    patchSelectValue(select, sync);

    const setIndex = (index) => {
      if (select.selectedIndex === index) return;
      select.selectedIndex = index;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      select.dispatchEvent(new Event('change', { bubbles: true }));
    };

    let menuHandle = null;
    const items = () => {
      // 输入框里还是当前选中项的名称时，列出全部选项；否则按输入筛选
      const text = input.value.trim();
      const q = text === selectedLabel() ? '' : text.toLowerCase();
      return Array.from(select.options)
        .map((option, index) => ({ value: option.value, label: option.text, index, selected: index === select.selectedIndex }))
        .filter(item => item.value !== '' && (!q || item.label.toLowerCase().includes(q)));
    };
    const show = () => {
      if (input.disabled) return;
      if (menuHandle && menuHandle.menu.isConnected) {
        menuHandle.update(items(), '');
        return;
      }
      wrap.classList.add('is-open');
      menuHandle = openMenu(input, items(), {
        emptyText: '没有匹配的选项',
        onChoose(item) {
          setIndex(item.index);
          input.value = item.label;
        },
        onClose() {
          menuHandle = null;
          wrap.classList.remove('is-open');
        }
      });
    };

    // 失去焦点时：清空 → 取消选择；与某项名称完全一致 → 选中它；其他输入 → 恢复为当前选中项
    input.addEventListener('blur', () => {
      const text = input.value.trim();
      if (!text) {
        const emptyIndex = Array.from(select.options).findIndex(option => option.value === '');
        if (emptyIndex >= 0) setIndex(emptyIndex);
      } else {
        const exact = Array.from(select.options).findIndex(option => option.value !== '' && option.text === text);
        if (exact >= 0) setIndex(exact);
      }
      input.value = selectedLabel();
    });
    input.addEventListener('focus', () => {
      input.select();
      show();
    });
    input.addEventListener('click', (event) => {
      event.stopPropagation();
      show();
    });
    input.addEventListener('input', (event) => {
      if (event.isTrusted) show();
    });

    sync();
  }

  // ---------- select 增强 ----------
  function enhance(select) {
    if (!select || select.dataset.gsaEnhanced === '1') return;
    select.dataset.gsaEnhanced = '1';
    if (select.dataset.gsaCombo) {
      enhanceSelectAsInput(select);
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'gsa-sel';
    // 继承宽度类（如 gsa-input-medium），去掉原生外观类
    select.classList.forEach((cls) => {
      if (cls !== 'gsa-select') wrap.classList.add(cls);
    });
    if (select.id) wrap.dataset.for = select.id;

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'gsa-sel-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const valueEl = document.createElement('span');
    valueEl.className = 'gsa-sel-value';
    const chevron = document.createElement('span');
    chevron.className = 'gsa-sel-chevron';
    chevron.setAttribute('aria-hidden', 'true');
    trigger.appendChild(valueEl);
    trigger.appendChild(chevron);

    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);
    wrap.appendChild(trigger);
    select.classList.add('gsa-sel-native');
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');

    // label[for] 指向原生 select：点击 label 时聚焦自定义触发器
    if (select.id) {
      document.querySelectorAll(`label[for="${CSS.escape(select.id)}"]`).forEach((label) => {
        label.addEventListener('click', (event) => {
          event.preventDefault();
          trigger.focus();
        });
      });
    }

    const sync = () => {
      const option = select.options[select.selectedIndex];
      valueEl.textContent = option ? option.text : '';
      valueEl.classList.toggle('is-placeholder', !option || option.value === '');
      trigger.disabled = select.disabled;
    };

    // 脚本直接赋值 value / selectedIndex 时同步显示
    patchSelectValue(select, sync);

    const open = () => {
      if (trigger.disabled) return;
      const items = Array.from(select.options).map((option, index) => ({
        value: option.value,
        label: option.text,
        index,
        muted: option.value === '',
        selected: index === select.selectedIndex
      }));
      trigger.setAttribute('aria-expanded', 'true');
      wrap.classList.add('is-open');
      openMenu(trigger, items, {
        searchable: items.length > SEARCH_THRESHOLD,
        onChoose(item) {
          if (select.selectedIndex !== item.index) {
            select.selectedIndex = item.index;
            select.dispatchEvent(new Event('input', { bubbles: true }));
            select.dispatchEvent(new Event('change', { bubbles: true }));
          }
          trigger.focus();
        },
        onClose() {
          trigger.setAttribute('aria-expanded', 'false');
          wrap.classList.remove('is-open');
        }
      });
    };

    trigger.addEventListener('click', (event) => {
      event.stopPropagation();
      if (wrap.classList.contains('is-open')) {
        closeActive();
      } else {
        open();
      }
    });
    trigger.addEventListener('keydown', (event) => {
      if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key) && !wrap.classList.contains('is-open')) {
        event.preventDefault();
        open();
      }
    });

    sync();
  }

  // ---------- datalist 输入框增强（联想列表） ----------
  function enhanceCombo(input) {
    if (!input || input.dataset.gsaEnhanced === '1') return;
    const listId = input.getAttribute('list');
    const datalist = listId && document.getElementById(listId);
    if (!datalist) return;
    input.dataset.gsaEnhanced = '1';
    input.removeAttribute('list'); // 不再使用系统提示
    input.setAttribute('autocomplete', 'off');
    input.classList.add('gsa-combo-input');

    let menuHandle = null;
    const buildItems = () => Array.from(datalist.options).map(option => ({ value: option.value, label: option.value }));
    const filtered = () => {
      const q = input.value.trim().toLowerCase();
      return buildItems().filter(item => !q || item.label.toLowerCase().includes(q)).slice(0, 200);
    };

    const show = () => {
      const items = filtered();
      if (menuHandle && menuHandle.menu.isConnected) {
        menuHandle.update(items, '');
        return;
      }
      menuHandle = openMenu(input, items, {
        emptyText: '没有匹配的小类',
        onChoose(item) {
          input.value = item.value;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          menuHandle = null;
        },
        onClose() {
          menuHandle = null;
        }
      });
    };

    input.addEventListener('focus', show);
    input.addEventListener('click', (event) => {
      event.stopPropagation();
      show();
    });
    input.addEventListener('input', (event) => {
      if (event.isTrusted) show();
    });
  }

  function enhanceAll(root) {
    const scope = root || document;
    scope.querySelectorAll('select').forEach(enhance);
    scope.querySelectorAll('input[list]').forEach(enhanceCombo);
  }

  window.gsaSelect = { enhance, enhanceCombo, enhanceAll, close: closeActive };
})();
