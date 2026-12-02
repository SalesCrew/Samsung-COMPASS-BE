import test from 'node:test';import assert from 'node:assert/strict';
import {sourceTargetPeriod,sourceCampaignMonth,sourcePeriod,validateContext,validateWeekly} from '../src/imports.ts';
import {supervisorGroup} from '../src/supervisorGroup.ts';
const period={from:'2026-09-28',through:'2026-11-01'},v=value=>({kind:'value',value});
const ctx={group:'IM',setting:'full',month:'2026-10',asOf:'2026-10-15',phase:'WEEKLY_PROGRESS',configurationVersion:'source',targetPeriod:period,metrics:[{id:'units',label:'Units',unit:'Stück',weight:100,active:true,dataset:'sellout',block:'IM'}]};
test('a tracker preserves the Excel campaign month and checked EDI end across month and year boundaries',()=>{
 const mappings=[['A','person.name','text'],['B','assignment.market','text'],['C','units.target','number']].map(([column,field,dataType])=>({column,field,dataType,sourceLabel:field,required:false,dataset:'sellout'}));
 const tracker=(campaign,edi)=>({name:'Weekly',headerRow:8,columns:mappings.map(m=>({key:m.column,label:m.sourceLabel})),allRows:[
  {row:2,cells:{A:v('IM SEC Monthly '+campaign)}},
  {row:4,cells:{A:v('Date'),B:v('30.11.2026 - 03.01.2027')}},
  ...(edi?[{row:7,cells:{A:v('EDI Data period'),B:v(edi)}}]:[]),
 ],data:[{row:9,cells:{A:v('Synthetic SEC'),B:v('Synthetic Market'),C:v(50)}}]});
 const dec={...ctx,month:'2026-12',asOf:'2026-11-30',phase:'TARGET_INITIALIZATION',targetPeriod:undefined};
 const sheet=tracker('202612','30.11.2026 - 30.11.2026');
 assert.equal(sourceCampaignMonth(sheet),'2026-12');
 assert.equal(sourcePeriod(sheet).asOf,'2026-11-30');
 assert.doesNotThrow(()=>validateContext(dec));
 const validated=validateWeekly(sheet,mappings,dec);
 assert.deepEqual(validated.issues,[]);
 assert.equal(validated.records[0].normalized.month,'2026-12');
 assert.equal(validated.records[0].normalized.metrics[0].actual,null);
 assert.ok(validateWeekly(sheet,mappings,{...dec,asOf:'2026-12-01'}).issues.some(i=>/Enddatum.*EDI Data period/.test(i.message)));
 assert.ok(validateWeekly(tracker('202612',null),mappings,dec).issues.some(i=>/braucht die Datei/.test(i.message)));
 assert.throws(()=>validateContext({...dec,phase:'MONTH_FINALIZATION'}),/Monatsabschluss/);
 assert.throws(()=>validateContext({...dec,asOf:'2026-11-24'}),/außerhalb/);
 const jan={...dec,month:'2027-01',asOf:'2026-12-28'};
 assert.doesNotThrow(()=>validateContext(jan));
 assert.deepEqual(validateWeekly(tracker('202701','28.12.2026 - 28.12.2026'),mappings,jan).issues,[]);
});
test('target metadata is validated and retained without altering signed source values',()=>{
 assert.doesNotThrow(()=>validateContext(ctx));
 assert.doesNotThrow(()=>validateContext({...ctx,targetPeriod:{from:'2027-01-01',through:'2027-01-02'}}));
 assert.throws(()=>validateContext({...ctx,targetPeriod:{from:'2026-11-01',through:'2026-09-28'}}),/Zielzeitraum/);
 assert.throws(()=>validateContext({...ctx,phase:'MONTH_FINALIZATION'}),/Zielzeitraum/);
 const mappings=[['A','person.name','text'],['B','assignment.market','text'],['C','units.target','number'],['D','units.actual','number']].map(([column,field,dataType])=>({column,field,dataType,sourceLabel:field,required:false,dataset:'sellout'}));
 const sheet={name:'Weekly',headerRow:2,columns:mappings.map(m=>({key:m.column,label:m.sourceLabel})),allRows:[{row:1,cells:{A:v('IM SEC Monthly 202610 (28.09. - 01.11.2026)')}}],data:[{row:3,cells:{A:v('Synthetic SEC'),B:v('Synthetic Market'),C:v(50),D:v(-2)}}]};
 assert.deepEqual(sourceTargetPeriod(sheet),period);assert.equal(sourceCampaignMonth(sheet),'2026-10');
 sheet.allRows.push({row:1,cells:{B:v('EDI Data period 28.09.2026 - 15.10.2026')}});assert.deepEqual(validateWeekly(sheet,mappings,ctx).issues,[]);assert(validateWeekly(sheet,mappings,{...ctx,month:'2026-11'}).issues.some(i=>/Kampagnenmonat/.test(i.message)));sheet.allRows.pop();
 const result=validateWeekly(sheet,mappings,ctx);assert.deepEqual(result.issues,[]);assert.deepEqual(result.records[0].normalized.targetPeriod,period);assert.equal(result.records[0].normalized.metrics[0].actual,-2);
 const {targetPeriod:excluded,...legacy}=ctx;assert.equal('targetPeriod' in validateWeekly(sheet,mappings,legacy).records[0].normalized,false);
});
test('group means retain informational dates and compare all paired weekly values',()=>{
 const row=(person,day,period)=>({id:person+day,person_id:person,assignment_id:person,department_id:'IM',month:'2026-10-01',revision:1,published_at:'2026-10-'+day+'T08:00:00Z',as_of:'2026-10-'+day,payload:{setting:'full',targetPeriod:period,metrics:[{key:'units',label:'Units',unit:'Stück',weight:100,actual:Number(day),target:50}]}});
 const changed={from:'2027-01-01',through:'2027-01-02'},weekly=[row('a','08',period),row('b','08',undefined),row('a','15',changed),row('b','15',undefined)];
 const source={members:['a','b'].map(person_id=>({person_id,setting:'full'})),reports:[],premiumRows:[],pointHistory:[],weekly};
 const stands=supervisorGroup(source,'IM','2026-10-20').weekly.stands;
 assert.deepEqual(stands[1].metrics[0].targetPeriodCoverage,{period:changed,known:1,total:2,different:false});
 assert.deepEqual(stands[1].metrics[0].change,{value:7,known:2,total:2});
 assert.equal(stands[1].metrics[0].actual.value,15);
 assert.equal(supervisorGroup(source,'IM','2026-10-09').weekly.stands[0].metrics[0].actual.value,8);
 assert.equal(supervisorGroup(source,'IM','2026-10-31').weekly.stands[1].metrics[0].actual.value,15);
});

test('weekly group notes carry only within their own assignment, month and source, without changing averages',()=>{
 const row=(person,day,hint,extra={})=>({id:person+day,person_id:person,assignment_id:person,department_id:'IM',month:'2026-10-01',revision:1,published_at:'2026-10-'+day+'T08:00:00Z',as_of:'2026-10-'+day,payload:{setting:'full',...(hint!==undefined?{targetPeriod:hint}:{}),metrics:[{key:'units',label:'Units',unit:'Stück',weight:100,actual:Number(day),target:50}]},...extra});
 const source={members:['a','b'].map(person_id=>({person_id,setting:'full'})),reports:[],premiumRows:[],pointHistory:[],weekly:[row('a','08',period),row('b','08',undefined),row('a','15',undefined),row('b','15',undefined)]},before=JSON.stringify(source);
 const stands=supervisorGroup(source,'IM','2026-10-20').weekly.stands;assert.deepEqual(stands[1].metrics[0].targetPeriodCoverage,{period,known:1,total:2,different:false});assert.deepEqual(stands[1].metrics[0].actual,{value:15,known:2,total:2});assert.deepEqual(stands[1].metrics[0].change,{value:7,known:2,total:2});assert.equal(JSON.stringify(source),before);
 const cleared=structuredClone(source);cleared.weekly[2].payload.targetPeriod=null;assert.equal(supervisorGroup(cleared,'IM','2026-10-20').weekly.stands[1].metrics[0].targetPeriodCoverage.known,0);
 const otherAssignment=structuredClone(source);otherAssignment.weekly[2].assignment_id='new-market';assert.equal(supervisorGroup(otherAssignment,'IM','2026-10-20').weekly.stands[1].metrics[0].targetPeriodCoverage.known,0);
 const conflict=structuredClone(source);conflict.weekly.push({...row('a','15',{from:'2026-10-01',through:'2026-10-02'}),id:'other-market',assignment_id:'other-market'});assert.equal(supervisorGroup(conflict,'IM','2026-10-20').weekly.stands[1].metrics[0].targetPeriodCoverage.different,true);
 const oldMonth=structuredClone(source);oldMonth.weekly[0].month='2026-09-01';oldMonth.weekly[0].as_of='2026-09-08';assert.equal(supervisorGroup(oldMonth,'IM','2026-10-20').weekly.stands[1].metrics[0].targetPeriodCoverage.known,0);
});
