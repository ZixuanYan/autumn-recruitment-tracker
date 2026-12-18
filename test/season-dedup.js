module.exports=({assert,run})=>{
  assert.equal(run(`findDuplicateRecord([records[0]],records[100])`),null);
  assert.equal(run(`findDuplicateRecord([records[0]],records[0]).mode`),'duplicate');
  assert.equal(run(`findDuplicateRecord([{...records[0],applicationUrl:'https://test.invalid'}],{...records[100],applicationUrl:'https://test.invalid'})`),null);
};
