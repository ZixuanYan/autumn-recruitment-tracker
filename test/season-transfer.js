module.exports=({assert,run})=>{
  const draft=run(`normalizeRecord(createTransferDraft(records[0],'2027-spring'))`);
  assert.equal(draft.sourceRecordId,'0');assert.notEqual(draft.id,'0');assert.equal(draft.stage,'待投递');
  assert.equal(draft.applicationDate,'');assert.equal(draft.offer,null);assert.equal(draft.timeline.length,1);
  for(const field of ['notes','mailRefs','events'])assert.equal(draft[field].length,0);
};
