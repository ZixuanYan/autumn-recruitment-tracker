module.exports=({assert,run})=>{
  assert.equal(run('renderStats();els.total.textContent'),24);
  assert.equal(run('scopedRecords().length'),30);assert.equal(run('getOfferRecords(scopedRecords()).length'),2);
  assert.equal(run(`aggregateCalendarItems(collectCalendarEvents(records)).length`),3);
  assert.equal(run(`recordsForMailEvent('m|2027-01-03|面试|2027-spring').length`),30);
  assert.equal(run(`getCrossSeasonReminders(records,seasonScope,new Date('2027-01-01')).offers.length`),3);
};
