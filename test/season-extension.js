module.exports=({assert,vm,fs,AJA})=>{
  const src=fs.readFileSync(require.resolve('../extension/background.js'),'utf8');
  const find=vm.runInNewContext(src.slice(src.indexOf('function findDuplicateRecord'),src.indexOf('async function getPendingQueue'))+';findDuplicateRecord',{AJA});
  const r={seasonId:'2027-autumn',company:'测试',position:'开发',applicationUrl:'https://test.invalid'};
  assert.equal(find([r],{...r,seasonId:'2027-spring'}),null);assert.equal(find([r],r).mode,'duplicate');
};
