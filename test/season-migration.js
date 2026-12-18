module.exports=({assert,run})=>{
  const result=run(`(()=>{const ids=new Set(['130','131','1']), options={seasonId:'2027-spring',ids};
    const next=applySeasonMigration(records,options);
    return [next.length,next[130].seasonId,next[132].seasonId,next[1].seasonId,next[130].updatedAt,
      JSON.stringify(next)===JSON.stringify(applySeasonMigration(next,options))]})()`);
  assert.deepEqual([...result],[135,'2027-spring','','2027-autumn',131,true]);
  assert.equal(run(`localStorage.setItem(TX_KEY,JSON.stringify({records,config:seasonConfig}));restoreSeasonJournal();readSetting(STORAGE_KEY,[]).length`),135);
  assert.equal(run('localStorage.getItem(TX_KEY)'),null);
};
