module.exports=({assert,run,buildSuggestion,env})=>{
  const parse=subject=>buildSuggestion({sourceUid:1,subject},{company:'测试企业0',position:'技术岗'});
  assert.equal(parse('2027 届春季校园招聘').graduationYear,2027);
  assert.equal(parse('秋招补录').seasonType,'autumn');assert.equal(parse('春招提前批').seasonType,'spring');
  assert.equal(parse('秋招与春招').seasonType,'');assert.equal(parse('二月面试').seasonType,'');
  env.suggestion=parse('2027 届春招');
  const html=run('mailCardHtml(suggestion)');assert.match(html,/mail-target-check/);assert.doesNotMatch(html,/mail-target-check" value="[^"]*" checked/);
};
