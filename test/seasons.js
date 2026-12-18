'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const {inlineJs} = require('./lib/load-src');
const AJA = Object.assign({}, ...['seasons','company-key','stages','company-types','default-resume'].map(f=>require('../shared/'+f)));
const {buildSuggestion} = require('../services/mail-sync/src/state');
const storage = new Map(), nodes = new Map();
const env = vm.createContext({AJA, console, self:{crypto}, crypto, TextEncoder, TextDecoder, btoa, atob, clearTimeout, setTimeout,
  document:{querySelector(key){if(!nodes.has(key)) nodes.set(key,{value:'',checked:false});return nodes.get(key)}},
  localStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)}});
const run = code=>vm.runInContext(code,env);
run(inlineJs.split('      bindSeasonUI();')[0]);
const fixture = Array.from({length:135},(_,i)=>({id:String(i),company:`测试企业${i>=100&&i<110?i-100:i}`,position:'技术岗',
  seasonId:i<100?'2027-autumn':i<130?'2027-spring':'',updatedAt:i+1,applicationDate:'2026-09-10',
  stage:i<3 || i===106 || i===107 ? 'Offer' : i<11?'一面':i<100?'已结束':i<106?'待投递':'已投递',
  events:[{id:`e${i}`,type:'面试',at:'2027-01-03T10:00',mailId:'m'}],notes:[{id:'note',text:'PRIVATE'}]}));
env.input=fixture;
run(`records=input.map(normalizeRecord); seasonScope='2027-spring'; offerRules=normalizeOfferRules(null)`);
assert.equal(AJA.buildSeasonId(2027,'spring'),'2027-spring');
assert.equal(AJA.isValidSeasonId('2027-fall'),false);
assert.equal(run('getScopedRecords(records,"2027").length'),130);
assert.equal(run('getScopedRecords(records,"none").length'),5);
assert.equal(run('getScopedRecords(records,"all").length'),135);
assert.equal(run('normalizeSeasonConfig(null,[{seasonId:"2029-autumn"}]).seasons.length'),4);
(async()=>{
 for(const name of ['season-migration','season-dedup','season-transfer','season-sync','season-views','season-mail','season-extension','record-preservation','season-export']) {
   await require('./'+name)({assert,run,fixture,storage,env,AJA,vm,fs,buildSuggestion});
   console.log(`✓ ${name}`);
 }
})().catch(err=>{console.error(err);process.exitCode=1});
