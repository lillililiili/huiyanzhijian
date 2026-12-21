(() => {
  const search = document.querySelector('#q');
  const type = document.querySelector('#type');
  const results = document.querySelector('#results');
  if (!search || !type || !results) return;
  const groups = Array.from(document.querySelectorAll('.asset-group'));
  function filter() {
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let total = 0;
    for (const group of groups) {
      let visible = 0;
      for (const item of group.querySelectorAll('li')) {
        const match = (!type.value || group.dataset.group === type.value) &&
          terms.every(term => item.dataset.find.includes(term));
        item.hidden = !match;
        if (match) visible++;
      }
      group.hidden = visible === 0;
      total += visible;
    }
    results.textContent = total ? '显示 ' + total + ' 项' : '没有匹配项，可清空关键词或切换类别。';
  }
  search.addEventListener('input', filter);
  type.addEventListener('change', filter);
  filter();
})();
