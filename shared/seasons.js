(function (root) {
  function parseSeasonId(id) {
    const match = typeof id === 'string' && /^(20\d{2})-(autumn|spring)$/.exec(id);
    return match ? { graduationYear: Number(match[1]), type: match[2] } : null;
  }
  function isValidSeasonId(id) { return !!parseSeasonId(id); }
  function buildSeasonId(year, type) {
    const id = `${year}-${type}`;
    return isValidSeasonId(id) ? id : '';
  }
  function getSeasonLabel(id) {
    const info = parseSeasonId(id);
    return info ? `${info.graduationYear} 届${info.type === 'autumn' ? '秋招' : '春招'}` : '未分类';
  }
  const api = { parseSeasonId, isValidSeasonId, buildSeasonId, getSeasonLabel };
  if (typeof module !== 'undefined') module.exports = api;
  root.AJA = Object.assign(root.AJA || {}, api);
})(globalThis);
