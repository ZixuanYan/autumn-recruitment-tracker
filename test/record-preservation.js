module.exports=async({assert,run,env})=>{
  env.FormData=class {entries(){return [['company','更新后'],['seasonId','2027-autumn'],['notes','bad']]}};
  await run(`editingId='0'; records[0].offer.ratings.fit=8; records[0].mailRefs=[{mailId:'test',uid:55,subject:'面试'}];
    collectTimeline=()=>records[0].timeline; collectEvents=()=>records[0].events;saveRecords=()=>true;
    render=closeDialog=flashRow=()=>{};submitForm({preventDefault(){}})`);
  const r=run('records[0]');assert.equal(r.company,'更新后');assert.equal(r.offer.ratings.fit,8);assert.equal(r.notes[0].text,'PRIVATE');assert.equal(r.mailRefs.length,1);
};
