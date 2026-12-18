module.exports=async({assert,run})=>{
  assert.equal(await run(`vaultFileName('')`),'vault-v2-plain.json');
  assert.match(await run(`vaultFileName('qa')`),/^vault-v2-[0-9a-f]{16}\.json$/);
  assert.equal(run(`mergeSeasonFields(records[0],records[100])`),null);
  assert.equal(run(`mergeSyncState({records:[{...records[0],seasonId:'2027-spring',seasonUpdatedAt:50}]}).mergedRecords[0].seasonId`),'2027-spring');
  assert.equal(await run(`(async()=>{const payload=await encryptSyncText(JSON.stringify(createEnvelope()),'case');return (await parseSyncPayload(JSON.stringify(payload),'case')).records.length})()`),135);
  await assert.rejects(run(`parseSyncPayload('{"schemaVersion":999}', '')`),/升级/);
};
