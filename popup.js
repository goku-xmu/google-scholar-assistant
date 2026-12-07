// popup.js

const casState = {
  majors: new Map(),
  minors: new Map(),
  selections: [],
  excludedJournals: new Set(), // 新增：排除的期刊列表
  loaded: false,
};

document.addEventListener('DOMContentLoaded', () => {
  // 初始化自定义弹窗
  initCustomAlert();
  initCustomConfirm();
  initCustomPrompt();

  // 所有下拉框与联想输入改用自定义组件（gsa-select.js），原生控件保留并同步取值
  if (window.gsaSelect) {
    window.gsaSelect.enhanceAll(document);
  }

  const dropdown = document.getElementById('journal-dropdown');
  const dropdownButton = dropdown.querySelector('.dropdown-button');
  const casDropdown = document.getElementById('cas-dropdown');
  const casDropdownButton = casDropdown.querySelector('.dropdown-button');
  const addCategoryButton = document.getElementById('add-category-button');
  const exportCategoryButton = document.getElementById('export-category-button'); // 新增
  const importCategoryButton = document.getElementById('import-category-button'); // 新增
  const modal = document.getElementById('add-category-modal');
  const closeModal = document.getElementById('close-modal');
  const saveNewCategoryButton = document.getElementById('save-new-category');
  const importFileInput = document.getElementById('import-file-input'); // 新增
  const journalSelectionCompleteButton = document.getElementById('journal-selection-complete'); // 新增
  const casSelectionCompleteButton = document.getElementById('cas-selection-complete'); // 新增
  const casAddMajorButton = document.getElementById('cas-add-major');
  const casAddMinorButton = document.getElementById('cas-add-minor');
  const casSelectedList = document.getElementById('cas-selected-list');
  const casSaveToCategoryButton = document.getElementById('cas-save-to-category');

  const journalInit = initializeJournalSources().then(() => {
    renderCategories();
  });

  const casInit = initializeCasFilters();

  Promise.all([journalInit, casInit]).then(() => {
    loadPreferences();
  });

  // 打开自定义分类面板（两个期刊范围面板同一时间只打开一个）
  dropdownButton.addEventListener('click', (event) => {
    event.stopPropagation();
    if (dropdown.classList.toggle('active')) casDropdown.classList.remove('active');
  });

  // 打开新锐分区面板
  casDropdownButton.addEventListener('click', (event) => {
    event.stopPropagation();
    if (casDropdown.classList.toggle('active')) dropdown.classList.remove('active');
  });

  document.getElementById('cas-clear-all')?.addEventListener('click', clearAllCasSelections);
  document.getElementById('cas-restore-excluded')?.addEventListener('click', restoreExcludedCasJournals);

  // 入口可用键盘打开；入口右侧显示当前选择摘要
  [dropdownButton, casDropdownButton].forEach((entry) => {
    entry.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        entry.click();
      }
    });
  });
  document.addEventListener('change', (event) => {
    if (event.target.classList && event.target.classList.contains('category-checkbox')) updateScopeSummaries();
  });
  const casCount = document.getElementById('cas-filter-count');
  if (casCount) {
    new MutationObserver(updateScopeSummaries).observe(casCount, { childList: true, characterData: true, subtree: true });
  }
  // 自定义分类重新渲染（增删类别）后同步摘要
  new MutationObserver(updateScopeSummaries).observe(document.getElementById('dropdown-content'), { childList: true });

  // 期刊范围面板只通过“选择完毕”按钮关闭：面板内弹出的提示框、确认框、
  // 被删除的条目等都不在面板 DOM 内，若按“点击外部即关闭”处理会误关面板。

  // 打开添加类别的模态框
  addCategoryButton.addEventListener('click', () => {
    modal.style.display = 'block';
  });

  // 打开导出功能
  exportCategoryButton.addEventListener('click', () => {
    exportAllJournalRanges();
  });

  // 选择完毕按钮事件
  journalSelectionCompleteButton.addEventListener('click', () => {
    dropdown.classList.remove('active');
    window.gsaSelect?.close();
    updateScopeSummaries();
  });

  // 新锐分区选择完毕按钮事件
  casSelectionCompleteButton.addEventListener('click', () => {
    casDropdown.classList.remove('active');
    window.gsaSelect?.close();
    updateScopeSummaries();
  });

  // 新增：打开导入功能
  importCategoryButton.addEventListener('click', () => {
    importFileInput.click();
  });

  // 处理文件导入
  importFileInput.addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (file) {
      const reader = new FileReader();
      reader.onload = function(e) {
        try {
          const importedData = JSON.parse(e.target.result);
          if (validateImportedData(importedData)) {
            importJournalRanges(importedData);
          } else {
            showCustomAlert('导入的JSON格式不正确。请确保文件符合标准格式。');
          }
        } catch (error) {
          console.error('JSON解析错误:', error);
          showCustomAlert('无法解析JSON文件。请检查文件格式。');
        }
      };
      reader.readAsText(file);
    }
    // 重置文件输入
    event.target.value = '';
  });


  // 关闭模态框
  closeModal.addEventListener('click', () => {
    modal.style.display = 'none';
  });

  // 在点击模态框外部时关闭
  window.addEventListener('click', (event) => {
    if (event.target == modal) {
      modal.style.display = 'none';
    }
  });

  // 保存新类别
  saveNewCategoryButton.addEventListener('click', () => {
    const categoryName = document.getElementById('new-category-name').value.trim();
    const journalsText = document.getElementById('new-category-journals').value.trim();

    if (!categoryName) {
      showCustomAlert('类别名称不能为空。');
      return;
    }

    if (!journalsText) {
      showCustomAlert('期刊名称不能为空。');
      return;
    }

    const journals = journalsText.split('\n').map(j => j.trim()).filter(j => j);

    if (journals.length === 0) {
      showCustomAlert('请至少输入一个期刊名称。');
      return;
    }

    addNewCategory(categoryName, journals).then(() => {
      modal.style.display = 'none';
      renderCategories();
      clearModalInputs();
    }).catch(err => {
      console.error('添加新类别时出错:', err);
      // 显示具体原因（如重名），不要被通用提示覆盖
      showCustomAlert(err?.message || '添加新类别失败，请重试。');
    });
  });

  const generateBtn = document.getElementById('generate-btn');
  const searchBtn = document.getElementById('search-btn');

  generateBtn.addEventListener('click', () => {
    generateAndCopyLink();
    savePreferences();
  });

  searchBtn.addEventListener('click', () => {
    directSearch();
    savePreferences();
  });

  // 使用事件委托来处理删除按钮的点击
  document.getElementById('dropdown-content').addEventListener('click', (e) => {
    if (e.target.classList.contains('delete-button')) {
      const category = e.target.getAttribute('data-category');
      showCustomConfirm(`确定要删除期刊类别「${category}」吗？此操作不可撤销，建议先导出备份。`, (confirmed) => {
        if (confirmed) {
          deleteCategory(category);
        }
      });
    }
  });

  if (casAddMajorButton) {
    casAddMajorButton.addEventListener('click', handleAddCasMajorSelection);
  }
  if (casAddMinorButton) {
    casAddMinorButton.addEventListener('click', handleAddCasMinorSelection);
  }
  if (casSelectedList) {
    casSelectedList.addEventListener('click', handleCasSelectionListClick);
  }
  if (casSaveToCategoryButton) {
    casSaveToCategoryButton.addEventListener('click', handleSaveCasSelectionToCategory);
  }

  // Theme toggle functionality
  initTheme();
  document.getElementById('theme-toggle').addEventListener('click', toggleTheme);

  // 检索式构建：AND / OR / NOT 三个按钮，点哪个就按哪种方式添加；输入框内回车 = AND
  // 解析与生成规则见 scholar-query.js（按谷歌学术实际的优先级：OR 先结合、括号无效）
  const queryBox = document.getElementById('query-box');

  function addSearchTerm(operator) {
    const fieldInput = document.getElementById('field-value');
    const terms = ScholarQuery.makeTerms(document.getElementById('field-select').value, fieldInput.value);
    const result = ScholarQuery.addTerms(queryBox.value, terms, operator);
    if (result.error) {
      showCustomAlert(result.error);
      return;
    }
    const apply = () => {
      queryBox.value = result.text;
      fieldInput.value = '';
      fieldInput.focus();
      renderQueryExplain();
    };
    if (result.warning) {
      const { lastWord, words } = result.warning;
      showCustomConfirm(
        `按谷歌学术的规则，OR 只会和前一个词「${lastWord}」组合，而不是和「${words}」整体组合。\n如果想让「${words}」整体与新条件二选一，请删掉这几个词，改用“精确短语”添加。\n仍然这样添加吗？`,
        (confirmed) => {
          if (confirmed) apply();
        }
      );
      return;
    }
    apply();
  }

  document.querySelectorAll('.op-btn').forEach((button) => {
    button.addEventListener('click', () => addSearchTerm(button.dataset.op));
  });
  document.getElementById('field-value').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      addSearchTerm('AND');
    }
  });
  queryBox.addEventListener('input', renderQueryExplain);

  // 添加清除搜索内容按钮事件
  const clearQueryBtn = document.getElementById('clear-query');
  clearQueryBtn.addEventListener('click', () => {
    document.getElementById('query-box').value = '';
    renderQueryExplain();
  });

  // 添加字段选择器变化事件，动态更新输入框占位符
  const fieldSelect = document.getElementById('field-select');
  const fieldValue = document.getElementById('field-value');

  fieldSelect.addEventListener('change', () => {
    const selectedField = fieldSelect.value;
    switch (selectedField) {
      case 'author':
        fieldValue.placeholder = '请输入作者姓名';
        break;
      case 'intitle':
        fieldValue.placeholder = '请输入标题关键词';
        break;
      case 'source':
        fieldValue.placeholder = '请输入期刊名称';
        break;
      case 'phrase':
        fieldValue.placeholder = '输入一个完整短语，按原样整体匹配';
        break;
      default:
        fieldValue.placeholder = '输入关键词，多个词用空格分开';
    }
  });
});


// 初始化journalSources，如果不存在则设置默认值
async function initializeJournalSources() {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(['journalSources', 'categoryOrder'], (data) => {
      if (!data.journalSources) {
        const defaultJournalSources = {
          '环境': [
            "Environmental Health Perspectives",
            "Environment International",
            "Journal of Hazardous Materials",
            "Environmental Science & Technology",
            "Nature Sustainability",
            "WATER RESEARCH",
            "Environmental Science and Ecotechnology"
          ],
          '综合': [
            "Nature Communications",
            "Science Advances",
            "Cell Reports",
            "Proceedings of the National Academy of Sciences"
          ],
          '医学': [
            "LANCET",
            "JAMA",
            "NEW ENGLAND JOURNAL OF MEDICINE",
            "NATURE MEDICINE"
          ]
          // 可根据需要添加更多类别和期刊源
        };
        const defaultCategoryOrder = ['环境', '综合', '医学'];
        chrome.storage.local.set({journalSources: defaultJournalSources, categoryOrder: defaultCategoryOrder}, () => {
          resolve();
        });
      } else if (!data.categoryOrder) {
        // 如果已经有journalSources但没有categoryOrder，则初始化
        const categories = Object.keys(data.journalSources);
        chrome.storage.local.set({categoryOrder: categories}, () => {
          resolve();
        });
      } else {
        resolve();
      }
    });
  });
}


// 渲染所有期刊类别
function renderCategories() {
  chrome.storage.local.get(['journalSources', 'categoryOrder'], (data) => {
    const journalSources = data.journalSources || {};
    const categoryOrder = data.categoryOrder || Object.keys(journalSources);
    const dropdownContent = document.getElementById('dropdown-content');

    // 清所有类别，保留"添加类别"、"导入类别"和"导出类别"按钮
    const existingCategories = dropdownContent.querySelectorAll('.category:not(#add-category):not(#import-category):not(#export-category)');
    existingCategories.forEach(cat => cat.remove());

    // 遍历所有类别并按照categoryOrder排序
    categoryOrder.forEach(category => {
      if (journalSources.hasOwnProperty(category)) {
        const journals = journalSources[category];

        const categoryDiv = document.createElement('div');
        categoryDiv.className = 'category';
        categoryDiv.setAttribute('data-category', category);
        categoryDiv.setAttribute('draggable', 'true'); // 使其可拖动

        const categoryHeader = document.createElement('div');
        categoryHeader.className = 'category-header';
        categoryHeader.style.width = '100%';

        const categoryLeft = document.createElement('div');
        categoryLeft.className = 'category-left';

        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'category-checkbox';
        checkbox.id = `${category}-checkbox`;
        checkbox.setAttribute('data-category', category);

        const label = document.createElement('label');
        label.htmlFor = `${category}-checkbox`;
        label.textContent = category;

        categoryLeft.appendChild(checkbox);
        categoryLeft.appendChild(label);

        const categoryRight = document.createElement('div');
        categoryRight.className = 'category-right';

        const infoSpan = document.createElement('span');
        infoSpan.className = 'category-info';
        infoSpan.setAttribute('data-category', category);
        // 显示本分类的期刊数量；点击展开查看/编辑，展开后变为“收起”
        const journalCount = Array.isArray(journals) ? journals.length : 0;
        infoSpan.dataset.label = `期刊 ${journalCount}`;
        infoSpan.textContent = infoSpan.dataset.label;
        infoSpan.title = '查看和编辑本分类的期刊';

        const copyButton = document.createElement('button');
        copyButton.className = 'copy-button';
        copyButton.setAttribute('data-category', category);
        copyButton.textContent = '复制';

        const deleteButton = document.createElement('button');
        deleteButton.className = 'delete-button';
        deleteButton.setAttribute('data-category', category);
        deleteButton.textContent = '删除';

        // 添加拖动手柄
        const dragHandle = document.createElement('span');
        dragHandle.className = 'drag-handle';
        dragHandle.innerHTML = '&#9776;'; // 使用汉堡菜单图标表示拖动

        categoryRight.appendChild(infoSpan);
        categoryRight.appendChild(copyButton);
        categoryRight.appendChild(deleteButton);
        categoryRight.appendChild(dragHandle); // 添加到右侧

        categoryHeader.appendChild(categoryLeft);
        categoryHeader.appendChild(categoryRight);

        categoryDiv.appendChild(categoryHeader);

        const journalsDiv = document.createElement('div');
        journalsDiv.className = 'journals';
        journalsDiv.id = `journals-${category}`;

        journals.forEach(journal => {
          const journalDiv = document.createElement('div');
          journalDiv.className = 'journal-item'; // 修改类名以便样式区分

          // 创建可编辑的文本输入框
          const journalInput = document.createElement('input');
          journalInput.type = 'text';
          journalInput.className = 'journal-input';
          journalInput.value = journal;
          journalInput.setAttribute('data-original', journal);

          // 创建删除按钮
          const deleteJournalBtn = document.createElement('button');
          deleteJournalBtn.className = 'delete-journal-btn';
          deleteJournalBtn.innerHTML = '×';
          deleteJournalBtn.title = '删除期刊';

          // 添加保存事件：成功后同步 data-original，保证后续再次改名/删除使用当前名称
          journalInput.addEventListener('change', (e) => {
            const input = e.target;
            const newValue = input.value.trim();
            const originalValue = input.getAttribute('data-original');
            if (newValue === originalValue) return;
            updateJournalName(category, originalValue, newValue, (ok, message) => {
              if (ok) {
                input.value = newValue;
                input.setAttribute('data-original', newValue);
              } else {
                input.value = originalValue;
                showCustomAlert(message);
              }
            });
          });

          // 添加删除事件
          deleteJournalBtn.addEventListener('click', () => {
            showCustomConfirm('确定要删除这个期刊吗？', (result) => {
              if (result) {
                removeJournal(category, journalInput.getAttribute('data-original'));
                journalDiv.remove();
              }
            });
          });

          journalDiv.appendChild(journalInput);
          journalDiv.appendChild(deleteJournalBtn);
          journalsDiv.appendChild(journalDiv);
        });

        // 添加新期刊的输入框
        const addJournalDiv = document.createElement('div');
        addJournalDiv.className = 'add-journal-container';

        const newJournalInput = document.createElement('input');
        newJournalInput.type = 'text';
        newJournalInput.className = 'new-journal-input';
        newJournalInput.placeholder = '添加新期刊...';

        const addJournalBtn = document.createElement('button');
        addJournalBtn.className = 'add-journal-btn';
        addJournalBtn.textContent = '+';
        addJournalBtn.title = '添加期刊';

        addJournalBtn.addEventListener('click', () => {
          const newJournal = newJournalInput.value.trim();
          if (newJournal) {
            addJournalToCategory(category, newJournal);
            newJournalInput.value = '';
          }
        });

        addJournalDiv.appendChild(newJournalInput);
        addJournalDiv.appendChild(addJournalBtn);
        journalsDiv.appendChild(addJournalDiv);

        categoryDiv.appendChild(journalsDiv);

        // 添加拖动事件
        addDragAndDropHandlers(categoryDiv);

        // 在添加期刊类别按钮之前插入类别
        const addCategoryElement = document.getElementById('add-category');
        dropdownContent.insertBefore(categoryDiv, addCategoryElement);
      }
    });

    // 渲染完成后重新绑定事件
    bindCategoryEvents();
  });
}


// 绑定类别相关的事件
function bindCategoryEvents() {
  const categoryInfos = document.querySelectorAll('.category-info');
  const copyButtons = document.querySelectorAll('.copy-button');

  // 处理"期刊"（展开/收起期刊列表）点击事件
  categoryInfos.forEach(info => {
    info.addEventListener('click', (e) => {
      const category = info.getAttribute('data-category');
      const journalsDiv = document.getElementById(`journals-${category}`);
      if (journalsDiv) {
        const expanded = journalsDiv.classList.toggle('visible');
        info.textContent = expanded ? '收起' : info.dataset.label;
      }
    });
  });

  // 处理复制按钮事件
  copyButtons.forEach(button => {
    button.addEventListener('click', (e) => {
      e.stopPropagation(); // 防止触发其他事件
      const category = button.getAttribute('data-category');
      copyJournalsByCategory(category);
    });
  });

  // 注意：我们不再在这里绑定删除按钮的事件，因为我们使用了事件委托
}


// 复制指定类别的期刊源名称
function copyJournalsByCategory(category) {
  chrome.storage.local.get(['journalSources'], (data) => {
    const journalSources = data.journalSources || {};
    if (journalSources.hasOwnProperty(category)) {
      const journals = journalSources[category];
      const journalList = journals.join('\n'); // 使用换行符分隔
      navigator.clipboard.writeText(journalList).then(() => {
        showCustomAlert(`已复制【${category}】类别的期刊源！`);
      }).catch(err => {
        console.error('复制失败:', err);
        showCustomAlert(`复制【${category}】类别的期刊源失败，请手动复制。`);
      });
    } else {
      showCustomAlert('未找到指定的期刊类别。');
    }
  });
}

// 删除指定类别
function deleteCategory(category) {
  chrome.storage.local.get(['journalSources', 'categoryOrder'], (data) => {
    let journalSources = data.journalSources || {};
    let categoryOrder = data.categoryOrder || [];

    if (journalSources.hasOwnProperty(category)) {
      delete journalSources[category];
      categoryOrder = categoryOrder.filter(cat => cat !== category);

      chrome.storage.local.set({journalSources: journalSources, categoryOrder: categoryOrder}, () => {
        renderCategories();
      });
    } else {
      console.error('未找到指定的期刊类别:', category);
    }
  });
}

// 期刊范围入口右侧的选择摘要
function updateScopeSummaries() {
  const setSummary = (id, text, hasValue) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = text;
    el.title = text;
    el.closest('.scope-entry')?.classList.toggle('has-value', hasValue);
  };

  const conditions = (typeof casState !== 'undefined' && casState.selections) ? casState.selections.length : 0;
  const journalCount = parseInt(document.getElementById('cas-filter-count')?.textContent || '0', 10) || 0;
  setSummary('cas-scope-summary', conditions ? `${conditions} 个条件 · ${journalCount} 种期刊` : '未选择', conditions > 0);

  const categories = Array.from(document.querySelectorAll('.category-checkbox:checked'))
    .map(cb => cb.getAttribute('data-category'));
  let text = '未选择';
  if (categories.length === 1) text = categories[0];
  else if (categories.length > 1) text = `${categories[0]} 等 ${categories.length} 类`;
  setSummary('journal-scope-summary', text, categories.length > 0);
}

// 在检索框下方用中文解读当前检索式：组之间"且"，组内"或"，排除项"不含"；每项可单独删除
function renderQueryExplain() {
  const box = document.getElementById('query-box');
  const explain = document.getElementById('query-explain');
  if (!box || !explain || !window.ScholarQuery) return;
  const parsed = ScholarQuery.parse(box.value);
  explain.innerHTML = '';
  if (!parsed.groups.length && !parsed.negatives.length) {
    explain.hidden = true;
    return;
  }
  explain.hidden = false;

  const add = (className, text) => {
    const el = document.createElement('span');
    el.className = className;
    el.textContent = text;
    explain.appendChild(el);
    return el;
  };
  const chip = (term, kind, groupIndex, termIndex) => {
    const el = document.createElement('span');
    el.className = `qx-chip${kind === 'negative' ? ' is-not' : ''}`;
    const label = document.createElement('span');
    label.textContent = (kind === 'negative' ? '不含 ' : '') + ScholarQuery.termLabel(term);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'qx-remove';
    remove.title = '删除此条件';
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      box.value = ScholarQuery.removeTerm(box.value, kind, groupIndex, termIndex);
      renderQueryExplain();
    });
    el.appendChild(label);
    el.appendChild(remove);
    return el;
  };

  add('qx-title', '检索含义');
  parsed.groups.forEach((group, groupIndex) => {
    if (groupIndex > 0) add('qx-op', '且');
    if (group.length > 1) add('qx-paren', '（');
    group.forEach((term, termIndex) => {
      if (termIndex > 0) add('qx-op qx-or', '或');
      explain.appendChild(chip(term, 'group', groupIndex, termIndex));
    });
    if (group.length > 1) add('qx-paren', '）');
  });
  parsed.negatives.forEach((term, termIndex) => {
    if (parsed.groups.length || termIndex > 0) add('qx-op', '且');
    explain.appendChild(chip(term, 'negative', 0, termIndex));
  });
}

// 根据当前表单构建谷歌学术检索链接；条件不完整时提示并返回 null
const SCHOLAR_QUERY_MAX_CHARS = 256;

// 估算检索式里有几个 source:"..." 完整落在前 256 个字符内
function estimateEffectiveJournals(query) {
  const matches = Array.from(query.matchAll(/source:"[^"]*"/g));
  const effective = matches.filter(m => m.index + m[0].length <= SCHOLAR_QUERY_MAX_CHARS).length;
  return { total: matches.length, effective };
}

function buildScholarSearchUrl(journalSources) {
  let query = document.getElementById('query-box').value.trim();
  const categoryCheckboxes = document.querySelectorAll('.category-checkbox:checked');
  const selectedCategories = Array.from(categoryCheckboxes).map(cb => cb.getAttribute('data-category'));
  const startYear = document.getElementById('start-year').value;
  const endYear = document.getElementById('end-year').value;
  const articleType = document.getElementById('article-type').value;
  const resultsPerPage = document.getElementById('results-per-page').value;
  const hasScopeSelection = selectedCategories.length > 0 || casState.selections.length > 0;

  if (!query && !hasScopeSelection) {
    showCustomAlert('请填写至少一个搜索条件或选择期刊范围。');
    return null;
  }
  if (startYear && endYear && parseInt(startYear, 10) > parseInt(endYear, 10)) {
    showCustomAlert('起始年份不能晚于结束年份。');
    return null;
  }

  // 只有"排除"条件时谷歌学术不返回任何结果
  const parsedQuery = ScholarQuery.parse(query);
  if (query && parsedQuery.groups.length === 0 && parsedQuery.negatives.length > 0 && !hasScopeSelection) {
    showCustomAlert('检索式里只有排除（NOT）条件，谷歌学术不会返回结果。请至少添加一个要包含的条件，或选择期刊范围。');
    return null;
  }

  const journalFilterExpr = buildJournalFilterExpression(selectedCategories, journalSources);
  if (hasScopeSelection && !journalFilterExpr) {
    // 选了期刊范围但没有任何可用期刊时，不能静默退化为全库检索
    showCustomAlert('所选期刊范围中没有可用的期刊（可能已全部被排除），请调整后再检索。');
    return null;
  }
  if (journalFilterExpr) {
    // 期刊串平铺、不加括号：谷歌学术中 | (OR) 先于空格 (AND) 结合，
    // "检索词 source:A|source:B" 即"检索词 且（A 或 B）"
    query = query ? `${query} ${journalFilterExpr}` : journalFilterExpr;
  }

  const params = new URLSearchParams({ q: query });
  if (startYear) params.set('as_ylo', startYear);
  if (endYear) params.set('as_yhi', endYear);
  params.set('as_rr', articleType);
  if (resultsPerPage !== '10') params.set('num', resultsPerPage);
  return `https://scholar.google.com/scholar?${params.toString()}`;
}

// 检索链接过长时先确认（期刊过多时谷歌学术可能检索失败）
function withSearchUrl(callback) {
  chrome.storage.local.get(['journalSources'], (data) => {
    const url = buildScholarSearchUrl(data.journalSources || {});
    if (!url) return;
    // 谷歌学术一次大约只识别检索式的前 256 个字符，超出部分会被忽略
    const query = new URL(url).searchParams.get('q') || '';
    if (query.length > SCHOLAR_QUERY_MAX_CHARS) {
      const { total, effective } = estimateEffectiveJournals(query);
      const scopeNote = total
        ? `当前期刊范围共 ${total} 种，按顺序大约只有前 ${effective} 种会生效（自定义分类在前，新锐分区在后）。`
        : '';
      showCustomConfirm(`检索式共 ${query.length} 个字符，谷歌学术一次大约只识别前 ${SCHOLAR_QUERY_MAX_CHARS} 个，超出的部分会被忽略。${scopeNote}\n建议缩小期刊范围，或分几次检索。是否仍然继续？`, (confirmed) => {
        if (confirmed) callback(url);
      });
      return;
    }
    callback(url);
  });
}

// 生成并复制链接（高级搜索）
function generateAndCopyLink() {
  withSearchUrl((url) => {
    navigator.clipboard.writeText(url).then(() => {
      showCustomAlert('链接已生成并复制到剪贴板！');
    }).catch(err => {
      console.error('复制失败:', err);
      showCustomAlert('复制链接失败，请手动复制。');
    });
  });
}

// 直接搜索（高级搜索）
function directSearch() {
  withSearchUrl((url) => {
    chrome.tabs.create({ url });
  });
}


// 期刊范围 → 平铺的 source:"..."|source:"..."（自定义分类在前、新锐分区在后，去重；不加括号，避免谷歌学术解析嵌套括号出错）
function buildJournalFilterExpression(selectedCategories, journalSources) {
  // | 两侧不留空格（已在谷歌学术实测与 " | " 结果一致），每种期刊省 2 个字符
  return getScopeJournals(selectedCategories, journalSources).map(scholarSourceTerm).join('|');
}

// 期刊名中的双引号会破坏 source:"..." 语法，直接去掉
function scholarSourceTerm(journal) {
  return `source:"${String(journal).replace(/"/g, '').trim()}"`;
}

function getScopeJournals(selectedCategories, journalSources) {
  const seen = new Set();
  const result = [];
  const add = (journal) => {
    const name = String(journal || '').trim();
    const key = name.toLowerCase().replace(/\s+/g, ' ');
    if (!name || seen.has(key)) return;
    seen.add(key);
    result.push(name);
  };
  selectedCategories.forEach((category) => {
    (Array.isArray(journalSources[category]) ? journalSources[category] : []).forEach(add);
  });
  getCasSelectedJournals().forEach(add);
  return result;
}


function getCasSelectedJournals(options = {}) {
  const { ignoreExclusions = false } = options;
  const result = new Set();

  casState.selections.forEach((selection) => {
    const collection = selection.type === 'major'
      ? casState.majors.get(selection.name)
      : casState.minors.get(selection.name);

    if (!collection) {
      return;
    }

    selection.quartiles.forEach((quartile) => {
      const journals = collection[quartile];
      if (journals && journals.size > 0) {
        journals.forEach((journal) => {
          // 只添加未被排除的期刊
          if (ignoreExclusions || !casState.excludedJournals.has(journal)) {
            result.add(journal);
          }
        });
      }
    });
  });

  return result;
}


function pruneExcludedCasJournals() {
  const availableJournals = getCasSelectedJournals({ ignoreExclusions: true });
  casState.excludedJournals = new Set(
    Array.from(casState.excludedJournals).filter((journal) => availableJournals.has(journal))
  );
}


function handleAddCasMajorSelection() {
  const majorSelect = document.getElementById('cas-major-select');
  const selectedMajor = majorSelect.value.trim();
  const quartiles = getCheckedQuartiles('.cas-major-quartile');

  if (!selectedMajor) {
    showCustomAlert('请选择需要筛选的大类。');
    return;
  }

  if (quartiles.length === 0) {
    showCustomAlert('请至少选择一个大类分区。');
    return;
  }

  if (!casState.majors.has(selectedMajor)) {
    showCustomAlert('未找到对应的大类数据，请重新选择。');
    return;
  }

  upsertCasSelection('major', selectedMajor, quartiles);
  clearCasInputsAfterAdd('major');
}


function handleAddCasMinorSelection() {
  const minorInput = document.getElementById('cas-minor-input');
  const selectedMinor = minorInput.value.trim();
  const quartiles = getCheckedQuartiles('.cas-minor-quartile');

  if (!selectedMinor) {
    showCustomAlert('请输入或选择小类名称。');
    return;
  }

  if (!casState.minors.has(selectedMinor)) {
    showCustomAlert('未找到对应的小类，请确保名称与数据一致。');
    return;
  }

  if (quartiles.length === 0) {
    showCustomAlert('请至少选择一个小类分区。');
    return;
  }

  upsertCasSelection('minor', selectedMinor, quartiles);
  clearCasInputsAfterAdd('minor');
}


function upsertCasSelection(type, name, quartiles) {
  const normalizedQuartiles = Array.from(new Set(quartiles.map(Number))).filter((q) => q >= 1 && q <= 4).sort();

  if (normalizedQuartiles.length === 0) {
    return;
  }

  const existing = casState.selections.find((item) => item.type === type && item.name === name);
  if (existing) {
    const merged = new Set([...(existing.quartiles || []), ...normalizedQuartiles]);
    existing.quartiles = Array.from(merged).sort();
  } else {
    casState.selections.push({ type, name, quartiles: normalizedQuartiles });
  }

  renderCasSelections();
  persistCasSelections();
}


function handleCasSelectionListClick(event) {
  const target = event.target;
  if (!target.classList.contains('cas-remove-btn')) {
    return;
  }

  // 阻止事件冒泡，防止触发文档级的点击事件导致下拉框关闭
  event.stopPropagation();

  const index = parseInt(target.getAttribute('data-index'), 10);
  if (Number.isNaN(index)) {
    return;
  }

  removeCasSelection(index);
}


function removeCasSelection(index) {
  if (index < 0 || index >= casState.selections.length) {
    return;
  }

  casState.selections.splice(index, 1);
  pruneExcludedCasJournals();
  renderCasSelections();
  persistCasSelections();
}


function renderCasSelections() {
  const container = document.getElementById('cas-selected-list');
  if (!container) {
    return;
  }

  container.innerHTML = '';

  if (casState.selections.length === 0) {
    const placeholder = document.createElement('div');
    placeholder.className = 'cas-selected-empty';
    placeholder.textContent = '未选择分区条件';
    container.appendChild(placeholder);
    return;
  }

  casState.selections.forEach((selection, index) => {
    const item = document.createElement('div');
    item.className = 'cas-selected-item';
    item.setAttribute('data-type', selection.type);

    const label = document.createElement('span');
    const typeLabel = selection.type === 'major' ? '大类' : '小类';
    label.textContent = `${typeLabel} · ${selection.name} · ${selection.quartiles.map((q) => `${q}区`).join('、')}`;

    const removeBtn = document.createElement('button');
    removeBtn.className = 'cas-remove-btn';
    removeBtn.setAttribute('data-index', String(index));
    removeBtn.setAttribute('aria-label', '移除该分区条件');
    removeBtn.textContent = '×';

    item.appendChild(label);
    item.appendChild(removeBtn);
    container.appendChild(item);
  });

  // 更新期刊筛选列表
  updateCasJournalFilter();
}

// 新增：更新期刊筛选列表
function updateCasJournalFilter() {
  const filterContent = document.getElementById('cas-filter-content');
  const filterCount = document.getElementById('cas-filter-count');

  if (!filterContent || !filterCount) {
    return;
  }

  // 获取所有选中的期刊
  const selectedJournals = Array.from(getCasSelectedJournals());

  // 更新计数
  filterCount.textContent = selectedJournals.length;

  // 一键清空 / 恢复已移除的期刊
  const clearBtn = document.getElementById('cas-clear-all');
  const restoreBtn = document.getElementById('cas-restore-excluded');
  if (clearBtn) clearBtn.hidden = casState.selections.length === 0;
  if (restoreBtn) {
    const excludedCount = casState.excludedJournals.size;
    restoreBtn.hidden = excludedCount === 0;
    restoreBtn.textContent = `恢复已移除（${excludedCount}）`;
  }

  // 清空内容
  filterContent.innerHTML = '';

  if (selectedJournals.length === 0) {
    const emptyDiv = document.createElement('div');
    emptyDiv.className = 'cas-filter-empty';
    emptyDiv.textContent = '未选择期刊';
    filterContent.appendChild(emptyDiv);
    return;
  }

  // 按字母排序期刊
  selectedJournals.sort();

  // 创建期刊列表
  selectedJournals.forEach((journal) => {
    const item = document.createElement('div');
    item.className = 'cas-journal-item';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'cas-journal-name';
    nameSpan.textContent = journal;
    nameSpan.title = journal; // 完整名称的tooltip

    const removeBtn = document.createElement('button');
    removeBtn.className = 'cas-journal-remove';
    removeBtn.textContent = '×';
    removeBtn.title = '移除此期刊';
    removeBtn.addEventListener('click', (event) => {
      event.stopPropagation(); // 阻止事件冒泡
      removeCasJournal(journal);
    });

    item.appendChild(nameSpan);
    item.appendChild(removeBtn);
    filterContent.appendChild(item);
  });
}

// 一键清空新锐分区：已选条件与已移除的期刊一并清空
function clearAllCasSelections() {
  const journalCount = getCasSelectedJournals().size;
  showCustomConfirm(`将清空全部 ${casState.selections.length} 个已选条件（共 ${journalCount} 种期刊），确定吗？`, (confirmed) => {
    if (!confirmed) return;
    casState.selections = [];
    casState.excludedJournals = new Set();
    renderCasSelections();
    updateCasJournalFilter();
    persistCasSelections();
  });
}

// 恢复被逐个移除的期刊
function restoreExcludedCasJournals() {
  casState.excludedJournals = new Set();
  updateCasJournalFilter();
}

// 修改：排除特定期刊
function removeCasJournal(journalName) {
  // 将期刊添加到排除列表
  casState.excludedJournals.add(journalName);

  // 重新渲染筛选列表
  updateCasJournalFilter();

  // 持久化排除列表
  persistCasSelections();
}


function clearCasInputsAfterAdd(type) {
  if (type === 'major') {
    const checkboxes = document.querySelectorAll('.cas-major-quartile');
    checkboxes.forEach((checkbox) => {
      checkbox.checked = false;
    });
  } else if (type === 'minor') {
    const checkboxes = document.querySelectorAll('.cas-minor-quartile');
    checkboxes.forEach((checkbox) => {
      checkbox.checked = false;
    });
    const minorInput = document.getElementById('cas-minor-input');
    if (minorInput) {
      minorInput.value = '';
    }
  }
}


function getCheckedQuartiles(selector) {
  return Array.from(document.querySelectorAll(selector))
    .filter((checkbox) => checkbox.checked)
    .map((checkbox) => Number(checkbox.value))
    .filter((value) => value >= 1 && value <= 4);
}


async function initializeCasFilters() {
  if (casState.loaded) {
    renderCasSelections();
    return;
  }

  try {
    await loadCasCsvData();
    populateCasControls();
    renderCasSelections();
  } catch (error) {
    console.error('初始化新锐分区失败:', error);
    renderCasSelections();
  }
}


// 加载新锐分区大类/小类数据（由 tools/build-journal-data.js 从 data/XR2026-UTF8.csv 预生成）
async function loadCasCsvData() {
  const response = await fetch(chrome.runtime.getURL('data/xr-categories.json'));

  if (!response.ok) {
    throw new Error(`加载新锐分区数据失败: ${response.status}`);
  }

  const { journals = [], majors = {}, minors = {} } = await response.json();
  const fill = (collection, source) => {
    Object.entries(source).forEach(([categoryName, quartileMap]) => {
      ensureCasEntry(collection, categoryName);
      Object.entries(quartileMap).forEach(([quartile, journalIds]) => {
        const target = collection.get(categoryName)[quartile];
        if (!target) return;
        journalIds.forEach((id) => {
          if (journals[id]) target.add(journals[id]);
        });
      });
    });
  };

  fill(casState.majors, majors);
  fill(casState.minors, minors);
  casState.loaded = true;
}


function ensureCasEntry(collection, name) {
  if (!collection.has(name)) {
    collection.set(name, {
      1: new Set(),
      2: new Set(),
      3: new Set(),
      4: new Set(),
    });
  }
}



function populateCasControls() {
  const majorSelect = document.getElementById('cas-major-select');
  const minorOptions = document.getElementById('cas-minor-options');

  if (!majorSelect || !minorOptions) {
    return;
  }

  const collator = new Intl.Collator('zh-Hans', { sensitivity: 'base' });

  const majors = Array.from(casState.majors.keys()).sort((a, b) => collator.compare(a, b));
  majorSelect.innerHTML = '<option value="">选择大类</option>';
  majors.forEach((major) => {
    const option = document.createElement('option');
    option.value = major;
    option.textContent = major;
    majorSelect.appendChild(option);
  });

  minorOptions.innerHTML = '';
  const minors = Array.from(casState.minors.keys()).sort((a, b) => collator.compare(a, b));
  minors.forEach((minor) => {
    const option = document.createElement('option');
    option.value = minor;
    minorOptions.appendChild(option);
  });
}


function persistCasSelections() {
  chrome.storage.local.set({
    casSelections: casState.selections.map((selection) => ({
      type: selection.type,
      name: selection.name,
      quartiles: Array.from(new Set(selection.quartiles || [])).sort(),
    })),
  });
}


function restoreCasSelectionsFromStorage(selections) {
  if (!Array.isArray(selections)) {
    casState.selections = [];
    renderCasSelections();
    return;
  }

  // 加载时重置排除期刊，仅在当前会话内生效
  casState.excludedJournals = new Set();

  casState.selections = selections
    .map((selection) => ({
      type: selection.type === 'minor' ? 'minor' : 'major',
      name: typeof selection.name === 'string' ? selection.name.trim() : '',
      quartiles: Array.isArray(selection.quartiles)
        ? Array.from(new Set(selection.quartiles.map((q) => Number(q)).filter((q) => q >= 1 && q <= 4))).sort()
        : [],
    }))
    .filter((selection) => {
      if (!selection.name || selection.quartiles.length === 0) {
        return false;
      }
      return selection.type === 'major'
        ? casState.majors.has(selection.name)
        : casState.minors.has(selection.name);
    });

  renderCasSelections();
}


// 添加新类别到journalSources
function addNewCategory(categoryName, journals) {
  return new Promise((resolve, reject) => {
    chrome.storage.local.get(['journalSources', 'categoryOrder'], (data) => {
      let journalSources = data.journalSources || {};
      let categoryOrder = data.categoryOrder || [];

      if (Object.prototype.hasOwnProperty.call(journalSources, categoryName)) {
        reject(new Error('该类别名称已存在，请选择其他名称。'));
        return;
      }

      journalSources[categoryName] = journals;
      categoryOrder.push(categoryName); // 将新类别添加到顺序末尾

      chrome.storage.local.set({journalSources: journalSources, categoryOrder: categoryOrder}, () => {
        resolve();
      });
    });
  });
}

// 清除模态框输入
function clearModalInputs() {
  document.getElementById('new-category-name').value = '';
  document.getElementById('new-category-journals').value = '';
}

// 保存用户选择到chrome.storage
function savePreferences() {
  chrome.storage.local.get(['journalSources', 'categoryOrder'], (data) => {
    const journalSources = data.journalSources || {};
    const categoryOrder = data.categoryOrder || [];
    const query = document.getElementById('query-box').value.trim();
    const categoryCheckboxes = document.querySelectorAll('.category-checkbox:checked');
    const selectedCategories = Array.from(categoryCheckboxes).map(cb => cb.getAttribute('data-category'));
    const startYear = document.getElementById('start-year').value;
    const endYear = document.getElementById('end-year').value;
    const articleType = document.getElementById('article-type').value; // 获取文章类型
    const resultsPerPage = document.getElementById('results-per-page').value; // 获取每页结果数

    chrome.storage.local.set({
      searchQuery: query,
      selectedCategories: selectedCategories,
      startYear: startYear,
      endYear: endYear,
      articleType: articleType, // 保存文章类型
      resultsPerPage: resultsPerPage, // 保存每页结果数
      casSelections: casState.selections.map((selection) => ({
        type: selection.type,
        name: selection.name,
        quartiles: Array.from(new Set(selection.quartiles || [])).sort(),
      })),
    });
  });
}

// 加载用户选择从chrome.storage
function loadPreferences() {
  chrome.storage.local.get(['searchQuery', 'selectedCategories', 'startYear', 'endYear', 'articleType', 'resultsPerPage', 'casSelections'], (data) => {
    if (data.casSelections) {
      restoreCasSelectionsFromStorage(data.casSelections);
    } else {
      restoreCasSelectionsFromStorage([]);
    }
    if (data.searchQuery) {
      document.getElementById('query-box').value = data.searchQuery;
    }
    renderQueryExplain();
    setTimeout(updateScopeSummaries, 0);
    if (data.selectedCategories) {
      // 不拼接选择器：类别名可能含引号等特殊字符
      const selected = new Set(data.selectedCategories);
      document.querySelectorAll('.category-checkbox').forEach(checkbox => {
        if (selected.has(checkbox.getAttribute('data-category'))) {
          checkbox.checked = true;
        }
      });
    }
    if (data.startYear) {
      document.getElementById('start-year').value = data.startYear;
    }
    if (data.endYear) {
      document.getElementById('end-year').value = data.endYear;
    }
    if (data.articleType) {
      document.getElementById('article-type').value = data.articleType; // 加载文章类型
    }
    if (data.resultsPerPage) {
      document.getElementById('results-per-page').value = data.resultsPerPage; // 加载每页结果数
    }
  });
}

// 添加拖动事件处理程序
function addDragAndDropHandlers(categoryDiv) {
  categoryDiv.addEventListener('dragstart', handleDragStart);
  categoryDiv.addEventListener('dragover', handleDragOver);
  categoryDiv.addEventListener('drop', handleDrop);
  categoryDiv.addEventListener('dragend', handleDragEnd);
}


let draggedElement = null;

function handleDragStart(e) {
  draggedElement = this;
  this.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
}

function handleDragOver(e) {
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  const target = e.currentTarget;
  if (target && target !== draggedElement && target.classList.contains('category')) {
    const bounding = target.getBoundingClientRect();
    const offset = bounding.y + (bounding.height / 2);
    if (e.clientY - bounding.y < bounding.height / 2) {
      target.parentNode.insertBefore(draggedElement, target);
    } else {
      target.parentNode.insertBefore(draggedElement, target.nextSibling);
    }
  }
}

function handleDrop(e) {
  e.stopPropagation();
  return false;
}

function handleDragEnd(e) {
  this.classList.remove('dragging');
  updateCategoryOrder();
}


// 更新类别顺序到storage
function updateCategoryOrder() {
  const categories = document.querySelectorAll('.dropdown-content .category:not(#add-category):not(#import-category):not(#export-category)');
  const newOrder = Array.from(categories).map(cat => cat.getAttribute('data-category'));

  chrome.storage.local.get(['categoryOrder'], (data) => {
    chrome.storage.local.set({categoryOrder: newOrder}, () => {
      console.log('类别顺序已更新。');
    });
  });
}

// 新增：导入期刊范围的函数
function importJournalRanges(importedData) {
  chrome.storage.local.get(['journalSources', 'categoryOrder'], (data) => {
    let journalSources = data.journalSources || {};
    let categoryOrder = data.categoryOrder || [];

    // 合并导入的数据
    for (const [category, journals] of Object.entries(importedData)) {
      if (journalSources.hasOwnProperty(category)) {
        // 如果类别已存在，合并期刊并去重
        const existingJournals = new Set(journalSources[category]);
        journals.forEach(journal => existingJournals.add(journal));
        journalSources[category] = Array.from(existingJournals);
      } else {
        // 如果类别不存在，添加新类别
        journalSources[category] = journals;
        categoryOrder.push(category);
      }
    }

    chrome.storage.local.set({journalSources: journalSources, categoryOrder: categoryOrder}, () => {
      showCustomAlert('期刊范围已成功导入，并与现有类别合并。');
      renderCategories();
    });
  });
}


// 验证导入的数据格式
function validateImportedData(data) {
  if (typeof data !== 'object' || Array.isArray(data) || data === null) {
    return false;
  }
  for (const [category, journals] of Object.entries(data)) {
    if (typeof category !== 'string') {
      return false;
    }
    if (!Array.isArray(journals)) {
      return false;
    }
    for (const journal of journals) {
      if (typeof journal !== 'string') {
        return false;
      }
    }
  }
  return true;
}

// 新增：导出全部期刊范围的函数
function exportAllJournalRanges() {
  chrome.storage.local.get(['journalSources', 'categoryOrder'], (data) => {
    const journalSources = data.journalSources || {};
    const categoryOrder = data.categoryOrder || Object.keys(journalSources);
    const exportData = {};
    categoryOrder.forEach(category => {
      exportData[category] = journalSources[category];
    });
    const jsonStr = JSON.stringify(exportData, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    
    const a = document.createElement('a');
    a.href = url;
    a.download = 'journal_ranges_backup.json';
    a.click();
    URL.revokeObjectURL(url);
  });
}


// 添加新的辅助函数来处理期刊的更新、删除和添加
function updateJournalName(category, oldName, newName, callback = () => {}) {
  if (!newName) {
    callback(false, '期刊名称不能为空。');
    return;
  }
  chrome.storage.local.get(['journalSources'], (data) => {
    const journalSources = data.journalSources || {};
    const journals = journalSources[category] || [];
    const index = journals.indexOf(oldName);
    if (index === -1) {
      callback(false, '未找到原期刊，可能已被修改，请重新打开插件。');
      return;
    }
    if (journals.includes(newName)) {
      callback(false, '该类别中已存在同名期刊。');
      return;
    }
    journals[index] = newName;
    chrome.storage.local.set({ journalSources }, () => {
      callback(true);
    });
  });
}

function removeJournal(category, journalName) {
  chrome.storage.local.get(['journalSources'], (data) => {
    const journalSources = data.journalSources;
    journalSources[category] = journalSources[category].filter(j => j !== journalName);
    chrome.storage.local.set({journalSources}, () => {
      console.log('期刊已删除');
    });
  });
}

function addJournalToCategory(category, newJournal) {
  chrome.storage.local.get(['journalSources'], (data) => {
    const journalSources = data.journalSources;
    if (!journalSources[category].includes(newJournal)) {
      journalSources[category].push(newJournal);
      chrome.storage.local.set({journalSources}, () => {
        renderCategories(); // 重新渲染以显示新添加的期刊
      });
    } else {
      showCustomAlert('该期刊已存在于此类别中');
    }
  });
}

// 初始化自定义提示弹窗
function initCustomAlert() {
  const customAlert = document.getElementById('custom-alert');
  const confirmBtn = document.getElementById('alert-confirm');
  
  confirmBtn.addEventListener('click', () => {
    customAlert.style.display = 'none';
  });
  
  // 点击弹窗外部区域关闭
  window.addEventListener('click', (event) => {
    if (event.target === customAlert) {
      customAlert.style.display = 'none';
    }
  });
}

// 自定义提示弹窗函数，替代原生alert
function showCustomAlert(message) {
  const customAlert = document.getElementById('custom-alert');
  const alertMessage = document.getElementById('alert-message');
  
  alertMessage.textContent = message;
  customAlert.style.display = 'block';
}

// 初始化自定义确认对话框
function initCustomConfirm() {
  const customConfirm = document.getElementById('custom-confirm');
  const confirmYesBtn = document.getElementById('confirm-yes-btn');
  const confirmNoBtn = document.getElementById('confirm-no-btn');
  
  // 点击弹窗外部区域关闭
  window.addEventListener('click', (event) => {
    if (event.target === customConfirm) {
      customConfirm.style.display = 'none';
      window.confirmCallback = null;
    }
  });
  
  // 点击"取消"按钮
  confirmNoBtn.addEventListener('click', () => {
    customConfirm.style.display = 'none';
    if (window.confirmCallback) {
      window.confirmCallback(false);
      window.confirmCallback = null;
    }
  });
  
  // 点击"确定"按钮
  confirmYesBtn.addEventListener('click', () => {
    customConfirm.style.display = 'none';
    if (window.confirmCallback) {
      window.confirmCallback(true);
      window.confirmCallback = null;
    }
  });
}

// 自定义确认对话框函数，替代原生confirm
function showCustomConfirm(message, callback) {
  const customConfirm = document.getElementById('custom-confirm');
  const confirmMessage = document.getElementById('confirm-message');
  
  confirmMessage.textContent = message;
  customConfirm.style.display = 'block';
  
  // 保存回调函数
  window.confirmCallback = callback;
}

// Theme toggle functionality
function initTheme() {
  const theme = localStorage.getItem('theme') || 'light';
  document.documentElement.setAttribute('data-theme', theme);
}

function toggleTheme() {
  const currentTheme = document.documentElement.getAttribute('data-theme');
  const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', newTheme);
  localStorage.setItem('theme', newTheme);
}

function handleSaveCasSelectionToCategory() {
  const journals = Array.from(getCasSelectedJournals());

  if (journals.length === 0) {
    showCustomAlert('当前没有可保存的期刊。');
    return;
  }

  showCustomPrompt('请输入要保存的自定义分类名称：', '', (inputValue) => {
    if (inputValue === null) {
      return;
    }

    const categoryName = String(inputValue).trim();
    if (!categoryName) {
      showCustomAlert('分类名称不能为空。');
      return;
    }

    saveCasSelectionToCustomCategory(categoryName, journals);
  });
}

function saveCasSelectionToCustomCategory(categoryName, journals) {
  if (!categoryName || journals.length === 0) {
    return;
  }

  chrome.storage.local.get(['journalSources', 'categoryOrder'], (data) => {
    const journalSources = data.journalSources || {};
    const categoryOrder = Array.isArray(data.categoryOrder) ? [...data.categoryOrder] : [];

    const uniqueJournals = Array.from(new Set(journals));
    uniqueJournals.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));

    const persistCategory = () => {
      journalSources[categoryName] = uniqueJournals;
      if (!categoryOrder.includes(categoryName)) {
        categoryOrder.push(categoryName);
      }

      chrome.storage.local.set({ journalSources, categoryOrder }, () => {
        renderCategories();
        showCustomAlert(`已将期刊保存到“${categoryName}”分类。`);
      });
    };

    if (Object.prototype.hasOwnProperty.call(journalSources, categoryName)) {
      showCustomConfirm(`分类“${categoryName}”已存在，是否覆盖原有期刊？`, (confirmed) => {
        if (confirmed) {
          persistCategory();
        }
      });
    } else {
      persistCategory();
    }
  });
}

function initCustomPrompt() {
  const customPrompt = document.getElementById('custom-prompt');
  const promptInput = document.getElementById('prompt-input');
  const promptOkBtn = document.getElementById('prompt-ok-btn');
  const promptCancelBtn = document.getElementById('prompt-cancel-btn');

  if (!customPrompt || !promptInput || !promptOkBtn || !promptCancelBtn) {
    return;
  }

  window.promptCallback = null;

  const closePrompt = (result) => {
    customPrompt.style.display = 'none';
    promptInput.value = '';

    if (typeof window.promptCallback === 'function') {
      const callback = window.promptCallback;
      window.promptCallback = null;
      callback(result);
    }
  };

  promptOkBtn.addEventListener('click', () => {
    closePrompt(promptInput.value);
  });

  promptCancelBtn.addEventListener('click', () => {
    closePrompt(null);
  });

  customPrompt.addEventListener('click', (event) => {
    if (event.target === customPrompt) {
      closePrompt(null);
    }
  });

  promptInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      closePrompt(promptInput.value);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      closePrompt(null);
    }
  });
}

function showCustomPrompt(message, defaultValue = '', callback = null) {
  const customPrompt = document.getElementById('custom-prompt');
  const promptMessage = document.getElementById('prompt-message');
  const promptInput = document.getElementById('prompt-input');

  if (!customPrompt || !promptMessage || !promptInput) {
    if (typeof callback === 'function') {
      callback(null);
    }
    return;
  }

  promptMessage.textContent = message;
  promptInput.value = defaultValue || '';
  customPrompt.style.display = 'block';
  window.promptCallback = typeof callback === 'function' ? callback : null;

  setTimeout(() => {
    promptInput.focus();
    promptInput.select();
  }, 0);
}
