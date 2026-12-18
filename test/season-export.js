module.exports=({assert,run})=>{
  const report=run(`buildShareReport(scopedRecords(),{scopeLabel:'2027 届春招'})`);
  assert.match(report,/共 30 条记录/);assert.doesNotMatch(report,/PRIVATE|更新后/);
  assert.equal(run('createEnvelope().recordCount'),135);
  assert.equal(run('collectCalendarExportEvents(scopedRecords(),{mode:"all"})[0].aggregate.total'),30);
};
