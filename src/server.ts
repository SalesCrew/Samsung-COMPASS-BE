import {dashboardPremiumRows,pendingMarketRanking,emptyDashboardHistory,type DashboardHistory} from './dashboardHistory.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { authAdmin, publicAuth, userDatabase } from './supabase.ts';
import { readWorkbook, type ServerSheet } from './workbook.ts';
import { privacyMappings, weeklyMappings, validateContext, sourcePeriod, sourceTargetPeriod, sourceCampaignMonth, type ImportContext } from './imports.ts';
import { type ImportPerson, type ImportAssignment } from './identity.ts';
import type { PersonChoices } from './recipients.ts';
import { prepareImport, exclusionFingerprint } from './importPreparation.ts';
import {correctedWeeklyScope} from './weeklyScope.ts';
import {activeAssignments,activeAssignmentRows,selectedAssignment} from './assignmentScope.ts';
import {ownPremiumHistory} from './premiumHistory.ts';
import { secPresentation, type PresentationSettings } from './presentation.ts';
import { isAdminRole, canInspectSEC, supervisorRouteAllowed, type AccountRole } from './access.ts';
import { recoveryWindowOpen, validNewPassword } from './recovery.ts';
import { supervisorGroup, type GroupSource } from './supervisorGroup.ts';
import { closingMappings, detectClosingGroup, excelMonth } from '../shared/closingImport.ts';
import type { SourceColumnMapping, AdminMetric } from '../shared/admin.ts';
import type { SupabaseClient } from '@supabase/supabase-js';
import { parseRoster, rosterForMonth, type RosterEntry } from './roster.ts';
import {readStaffingPlan,staffingOverview,type StaffingEvidence} from './staffing.ts';
import {withReportComments,type ReportComments} from './reportComments.ts';
import {readTargetPeriod} from '../shared/targetPeriod.ts';
import {importPeopleOptions} from './importPeople.ts';
import {readSalesRace,ownSalesRaces,raceCoverage,raceDepartmentsFor,visibleRaceEnd,currentRaces,type SalesRaceParse,type StoredSalesRace,type OwnSalesRace} from './salesRace.ts';

type Profile={user_id:string;email:string;display_name:string;role:AccountRole;department_ids:string[];person_id:string|null;primary_department:string|null;setting:string;active:boolean;must_change_password:boolean;is_test:boolean};
type Session={token:string;profile:Profile;db:SupabaseClient};
class APIError extends Error { status:number;code:string;constructor(status:number,message:string,code='REQUEST_FAILED'){super(message);this.status=status;this.code=code;} }
const origins=new Set((process.env.FRONTEND_ORIGINS??'http://127.0.0.1:4319,http://localhost:4319').split(',').map(s=>s.trim()));
const previews=new Map<string,{owner:string;filename:string;hash:string;sheets:ServerSheet[];expires:number;salesRace?:SalesRaceParse}>();
const loginAttempts=new Map<string,{count:number;until:number}>();
const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Vienna',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
function send(res:ServerResponse,status:number,data:unknown){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'});res.end(JSON.stringify(data));}
async function body(req:IncomingMessage,max=2*1024*1024){const chunks:Buffer[]=[];let size=0;for await(const c of req){size+=c.length;if(size>max)throw new APIError(413,'Datei oder Anfrage ist zu groß.');chunks.push(Buffer.from(c));}return Buffer.concat(chunks);}
async function json(req:IncomingMessage){try{return JSON.parse((await body(req)).toString()) as Record<string,unknown>;}catch(e){if(e instanceof APIError)throw e;throw new APIError(400,'Ungültige Anfrage.');}}
function failDB(error:{message:string;code?:string}|null){if(error)throw new APIError(error.code==='42501'?403:400,'Die Datenbank hat die Anfrage abgelehnt.',error.code??'DATABASE_ERROR');}
async function session(req:IncomingMessage):Promise<Session>{
 const token=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
 if(!token)throw new APIError(401,'Bitte anmelden.','AUTH_REQUIRED');
 const db=userDatabase(token);const {data,error}=await db.auth.getUser(token);
 if(error||!data.user)throw new APIError(401,'Die Sitzung ist abgelaufen. Bitte erneut anmelden.','AUTH_REQUIRED');
 const result=await db.from('sec_accounts').select('*').eq('user_id',data.user.id).maybeSingle();
 failDB(result.error);if(!result.data?.active)throw new APIError(403,'Dein Zugang ist noch nicht freigeschaltet oder wurde deaktiviert.','ACCOUNT_DISABLED');
 return{token,db,profile:result.data as Profile};
}
function admin(s:Session,department?:string){
 if(s.profile.must_change_password)throw new APIError(403,'Bitte zuerst dein Passwort ändern.','PASSWORD_CHANGE_REQUIRED');
 if(!isAdminRole(s.profile.role)||department&&s.profile.role!=='app_admin'&&!s.profile.department_ids.includes(department))throw new APIError(403,'Für diesen Bereich fehlen dir die Rechte.','FORBIDDEN');
}
async function allRows(db:SupabaseClient,table:string,filters:Record<string,string>={},order='created_at',select='*'){
 const rows:Record<string,unknown>[]=[];
 for(let offset=0;offset<100000;offset+=1000){let q=db.from(table).select(select).order(order).order(table==='sec_accounts'?'user_id':table==='sec_read_receipts'?'report_id':table==='sec_retention_policies'?'category':'id').range(offset,offset+999);for(const[k,v]of Object.entries(filters))q=q.eq(k,v);const{data,error}=await q;failDB(error);rows.push(...(data??[]) as unknown as Record<string,unknown>[]);if((data?.length??0)<1000)return rows;}
 throw new APIError(413,'Bitte den Zeitraum oder Bereich weiter eingrenzen.');
}
async function reportComments(s:Session,assignment:string|null,reports:Record<string,unknown>[]){
 if(!reports.length)return reports;
 const{data,error}=await s.db.rpc('sec_closing_comments',{p_assignment:assignment});failDB(error);
 return withReportComments(reports,(data??[]) as ReportComments[]);
}
async function storedStaffing(s:Session,ctx:ImportContext):Promise<StaffingEvidence[]>{
 if(ctx.phase==='MONTH_FINALIZATION')return[];
 const imports=await allRows(s.db,'sec_imports',{month:ctx.month+'-01'});
 const batches=imports.filter(i=>['TARGET_INITIALIZATION','WEEKLY_PROGRESS'].includes(String(i.phase))&&['draft','published'].includes(String(i.status))&&String(i.as_of)<=ctx.asOf&&['HE','IM'].includes(String(i.department_id)));
 const byId=new Map(batches.map(i=>[String(i.id),i])),evidence:StaffingEvidence[]=[];
 for(let start=0;start<batches.length;start+=50){
  const ids=batches.slice(start,start+50).map(i=>String(i.id));
  for(let offset=0;offset<100000;offset+=1000){
   const {data,error}=await s.db.from('sec_import_rows').select('id,import_id,person_id,normalized,fields').in('import_id',ids).order('id').range(offset,offset+999);failDB(error);
   for(const row of data??[]){const batch=byId.get(row.import_id);if(!batch)continue;
    const stored=readStaffingPlan(row.normalized?.staffing),market=row.fields?.['assignment.market']?.value;
    // Older imports may confirm a received side; they never invent a two-division staffing plan.
    const plan=stored??(typeof market==='string'&&market.length>0?{version:1 as const,market,source:batch.department_id as 'HE'|'IM',expected:{}}:null);
    if(!plan||plan.source!==batch.department_id)continue;
    evidence.push({importId:row.import_id,source:plan.source,asOf:String(batch.as_of),savedAt:String(batch.published_at??batch.created_at),status:batch.status as 'draft'|'published',personId:row.person_id,plan,...(!stored?{legacy:true}:{})});
   }
   if((data?.length??0)<1000)break;
   if(offset===99000)throw new APIError(413,'Bitte den Importzeitraum weiter eingrenzen.');
  }
 }
 return evidence;
}
function context(input:Record<string,unknown>):ImportContext{
 const ctx:ImportContext={group:String(input.group) as ImportContext['group'],setting:(input.group==='DA'?String(input.setting??'full'):'full') as ImportContext['setting'],month:String(input.month??''),phase:String(input.phase) as ImportContext['phase'],asOf:String(input.asOf??''),configurationVersion:'source-v1',metrics:[]};
 if(input.targetPeriod!=null){const period=readTargetPeriod(input.targetPeriod);if(!period||ctx.phase==='MONTH_FINALIZATION')throw new APIError(400,'Zielzeitraum ungültig. Wähle bei Wochenständen zwei gültige Daten; bis darf nicht vor von liegen. Der Zeitraum ist ein optionaler Hinweis.');ctx.targetPeriod=period;}
 validateContext(ctx);if(!['TARGET_INITIALIZATION','WEEKLY_PROGRESS','MONTH_FINALIZATION'].includes(ctx.phase))throw new APIError(400,'Importphase wählen.');
 if(ctx.asOf>today())throw new APIError(400,'Zukünftige Datenstände können nicht veröffentlicht werden.');
 return ctx;
}
async function configFor(s:Session,ctx:ImportContext,configId?:unknown){
 const firstDay=ctx.month+'-01';
 const year=Number(ctx.month.slice(0,4)),month=Number(ctx.month.slice(5,7));
 const lastDay=new Date(Date.UTC(year,month,0)).toISOString().slice(0,10);
 const configurationDay=ctx.asOf<firstDay?firstDay:ctx.asOf>lastDay?lastDay:ctx.asOf;
 let q=s.db.from('sec_config_versions').select('*').eq('department_id',ctx.group).eq('setting',ctx.setting).lte('effective_from',configurationDay).order('effective_from',{ascending:false}).order('version',{ascending:false}).limit(1);
 if(typeof configId==='string'&&configId)q=q.eq('id',configId);
 const{data,error}=await q;failDB(error);const config=data?.[0];
 if(configId&&!config)throw new APIError(400,'Die Konfiguration passt nicht zu Bereich, Zuordnung und Monat.');
 ctx.configurationVersion=config?.id??'source-'+ctx.group+'-'+ctx.setting+'-v1';
 ctx.metrics=(config?.definition?.metrics??[]) as AdminMetric[];return config;
}
/** The viewed assignment was authorized before this call (own assignment or the inspection RPC).
 * The service role reads all markets of a race; only the viewed market's row is returned.
 * A missing table or a read error never breaks the dashboard: the block then stays hidden. */
async function salesRacesFor(assignmentId:string|null|undefined,calendarDay:string):Promise<OwnSalesRace[]>{
 if(!assignmentId)return[];
 try{
  const assignment=await authAdmin.from('sec_assignments').select('department_id,market').eq('id',assignmentId).maybeSingle();
  if(assignment.error||!assignment.data)return[];
  const departments=raceDepartmentsFor(String(assignment.data.department_id));if(!departments.length)return[];
  const{data,error}=await authAdmin.from('sec_sales_races').select('id,department_id,name,race_key,starts_on,ends_on,data_from,as_of,source_updated_at,progress,categories,markets,status,published_at').in('department_id',departments).gte('ends_on',visibleRaceEnd(calendarDay)).lte('starts_on',calendarDay).order('as_of',{ascending:false}).limit(200);
  if(error){console.error('Sales race read failed',{code:error.code});return[];}
  return ownSalesRaces((data??[]) as StoredSalesRace[],{department_id:String(assignment.data.department_id),market:String(assignment.data.market)},calendarDay);
 }catch{return[];}
}
const server=createServer(async(req,res)=>{
 const origin=req.headers.origin;
 if(origin&&!origins.has(origin)){send(res,403,{error:'Diese Herkunft ist nicht freigegeben.',code:'ORIGIN_NOT_ALLOWED'});return;}
 if(origin){res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');}
 res.setHeader('Access-Control-Allow-Headers','Authorization,Content-Type,X-File-Name');
 res.setHeader('Access-Control-Allow-Methods','GET,POST,PATCH,OPTIONS');
 if(req.method==='OPTIONS'){res.writeHead(204);res.end();return;}
 const url=new URL(req.url??'/','http://backend.local');const route=url.pathname.replace(/^\/api/,'');const method=req.method??'GET';
 try{
  if(route==='/health'&&method==='GET'){const{error}=await authAdmin.from('sec_departments').select('id').limit(1);send(res,error?503:200,{ok:!error,database:!error});return;}
  if(route==='/auth/login'&&method==='POST'){
   const key=req.socket.remoteAddress??'local';const old=loginAttempts.get(key);const attempt=old&&old.until>Date.now()?old:{count:0,until:Date.now()+600000};attempt.count++;loginAttempts.set(key,attempt);
   if(attempt.count>60)throw new APIError(429,'Zu viele Anmeldeversuche. Bitte später erneut versuchen.');
   const b=await json(req);if(typeof b.email!=='string'||typeof b.password!=='string')throw new APIError(400,'E-Mail und Passwort eingeben.');
   const{data,error}=await publicAuth().auth.signInWithPassword({email:b.email,password:b.password});
   if(error||!data.session)throw new APIError(401,'E-Mail oder Passwort stimmen nicht.','INVALID_LOGIN');
   send(res,200,{session:data.session});return;
  }
  const s=await session(req);
  const status=await s.db.rpc('sec_auth_status');failDB(status.error);
  if(route==='/me'&&method==='GET'){send(res,200,{profile:s.profile,calendarDay:today(),...status.data});return;}
  if(route==='/auth/logout'&&method==='POST'){const{error}=await authAdmin.auth.admin.signOut(s.token,'local');if(error)throw new APIError(400,'Abmelden fehlgeschlagen.');send(res,200,{ok:true});return;}
  if(status.data?.mfaRequired)throw new APIError(403,'Bitte den zweiten Faktor bestätigen.','MFA_REQUIRED');
  if(route==='/auth/recovery-password'&&method==='POST'){
   // Passwort vergessen: the session comes from the e-mailed one-time link, so the current password is not asked.
   if(!recoveryWindowOpen(s.token))throw new APIError(403,'Der Link zum Zurücksetzen ist abgelaufen. Bitte fordere auf der Anmeldeseite einen neuen an.','RECOVERY_EXPIRED');
   const b=await json(req);if(!validNewPassword(b.newPassword))throw new APIError(400,'Das neue Passwort muss 12–128 Zeichen haben.');
   const changed=await authAdmin.auth.admin.updateUserById(s.profile.user_id,{password:b.newPassword});
   if(changed.error)throw new APIError(400,changed.error.code==='weak_password'?'Bitte wähle ein sichereres Passwort.':'Passwort konnte nicht geändert werden.');
   const result=await authAdmin.from('sec_accounts').update({must_change_password:false,updated_at:new Date().toISOString()}).eq('user_id',s.profile.user_id);failDB(result.error);
   const audit=await authAdmin.from('sec_audit_events').insert({actor_id:s.profile.user_id,department_id:null,action:'account.password_recovered',resource_type:'account',resource_id:s.profile.user_id,details:{}});failDB(audit.error);
   await authAdmin.auth.admin.signOut(s.token,'global');
   send(res,200,{ok:true,signInAgain:true});return;
  }
  if((route==='/auth/password'||route==='/admin/password')&&method==='POST'){
   if(route==='/admin/password')admin(s);
   const b=await json(req);if(typeof b.currentPassword!=='string'||typeof b.newPassword!=='string'||b.newPassword.length<12||b.newPassword.length>128)throw new APIError(400,'Das neue Passwort muss 12–128 Zeichen haben.');
   if(route==='/admin/password'&&(typeof b.confirmPassword!=='string'||b.confirmPassword!==b.newPassword))throw new APIError(400,'Die neuen Passwörter stimmen nicht überein.');
   const verified=await publicAuth().auth.signInWithPassword({email:s.profile.email,password:b.currentPassword});
   if(verified.error||verified.data.user?.id!==s.profile.user_id)throw new APIError(401,'Das bisherige Passwort stimmt nicht.');
   const changed=await authAdmin.auth.admin.updateUserById(s.profile.user_id,{password:b.newPassword});
   if(changed.error)throw new APIError(400,'Passwort konnte nicht geändert werden.');
   const result=await authAdmin.from('sec_accounts').update({must_change_password:false,updated_at:new Date().toISOString()}).eq('user_id',s.profile.user_id);
   failDB(result.error);await authAdmin.auth.admin.signOut(s.token,'global');
   send(res,200,{ok:true,signInAgain:true});return;
  }
  if(s.profile.must_change_password)throw new APIError(403,'Bitte zuerst dein Passwort ändern.','PASSWORD_CHANGE_REQUIRED');
  if(s.profile.role==='supervisor'&&!supervisorRouteAllowed(route,method))throw new APIError(403,'Der Supervisorzugang ist ausschließlich zum Ansehen freigegeben.','READ_ONLY');
  if(route==='/notice'&&method==='POST'){const b=await json(req);const{error}=await s.db.rpc('sec_ack_notice',{p_version:b.version});failDB(error);send(res,200,{ok:true});return;}
  if(route==='/supervisor/people'&&method==='GET'){
   if(!canInspectSEC(s.profile.role))throw new APIError(403,'Supervisorzugang erforderlich.','FORBIDDEN');
   const{data,error}=await s.db.rpc('sec_supervisor_directory');failDB(error);send(res,200,{people:data});return;
  }
  const groupMatch=route.match(/^\/supervisor\/groups\/(HE|DA|IM|LH|ST)$/);
  if(groupMatch&&method==='GET'){
   if(!canInspectSEC(s.profile.role))throw new APIError(403,'Supervisorzugang erforderlich.','FORBIDDEN');
   const{data,error}=await s.db.rpc('sec_supervisor_group_source',{p_department:groupMatch[1]});failDB(error);
   send(res,200,supervisorGroup(data as GroupSource,groupMatch[1] as Parameters<typeof supervisorGroup>[1],today()));return;
  }
  if(route==='/dashboard'&&method==='GET'){
   if(canInspectSEC(s.profile.role)){
    if(url.searchParams.has('testMonth')||url.searchParams.has('testDay'))throw new APIError(403,'Prüfstände sind für diesen Zugang nicht freigegeben.','FORBIDDEN');
    const assignment=url.searchParams.get('assignment');
    if(assignment&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(assignment))throw new APIError(400,'Ungültige SEC-Auswahl.');
    const{data,error}=await s.db.rpc('sec_supervisor_dashboard',{p_assignment:assignment||null});failDB(error);
    const{premiumRows,...dashboard}=data;
    send(res,200,{...dashboard,reports:await reportComments(s,dashboard.selectedAssignment??null,dashboard.reports),salesRaces:await salesRacesFor(dashboard.selectedAssignment,today()),profile:s.profile,readOnly:true,premiumHistory:dashboard.subject?ownPremiumHistory(premiumRows,dashboard.subject.person_id,dashboard.subject.primary_department):[],calendarDay:today()});return;
   }
   const realCalendarDay=today();const testDay=url.searchParams.get('testDay');const testMonth=url.searchParams.get('testMonth')??testDay?.slice(0,7);let calendarDay=realCalendarDay;
   if(s.profile.is_test){
    const{data,error}=await s.db.rpc('sec_own_presentation');failDB(error);
    if(data){
     const settings=data as PresentationSettings,selected=url.searchParams.get('assignment');
     if(selected&&selected!==settings.assignmentId)throw new APIError(403,'Marktzuordnung nicht freigegeben.');
     send(res,200,secPresentation(s.profile,settings,realCalendarDay,selected));return;
    }
   }
   if(testMonth){
    if(!s.profile.is_test||s.profile.role!=='sec')throw new APIError(403,'Der Prüfmonat ist nur für freigegebene Testkonten verfügbar.');
    if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(testMonth)||testMonth>realCalendarDay.slice(0,7))throw new APIError(400,'Ungültiger Prüfmonat.');
    calendarDay=testMonth===realCalendarDay.slice(0,7)?realCalendarDay:testMonth+'-'+String(new Date(Date.UTC(Number(testMonth.slice(0,4)),Number(testMonth.slice(5,7)),0)).getUTCDate()).padStart(2,'0');
    if(testDay){const parsed=new Date(testDay+'T12:00:00Z');if(!/^\d{4}-\d{2}-\d{2}$/.test(testDay)||!testDay.startsWith(testMonth+'-')||testDay>realCalendarDay||!Number.isFinite(parsed.valueOf())||parsed.toISOString().slice(0,10)!==testDay)throw new APIError(400,'Ungültiger Prüfstand.');calendarDay=testDay;}
   }
   if(!s.profile.person_id){send(res,200,{profile:s.profile,assignments:[],reports:[],weekly:[],read:[],pointHistory:[],calendarDay:today()});return;}
   const assignments=await allRows(s.db,'sec_assignments',{person_id:s.profile.person_id},'created_at');
   const matching=activeAssignments(assignments).filter(a=>a.department_id===s.profile.primary_department&&(a.department_id!=='DA'||a.setting===s.profile.setting));
   const selected=selectedAssignment(url.searchParams.get('assignment'),assignments,matching);
   if(selected&&!matching.some(a=>a.id===selected))throw new APIError(403,'Marktzuordnung nicht freigegeben.');
   const [reports,weekly,read,history,premiumRows]=selected?await Promise.all([allRows(s.db,'sec_monthly_reports',{assignment_id:selected},'published_at'),allRows(s.db,'sec_weekly_snapshots',{assignment_id:selected},'published_at'),allRows(s.db,'sec_read_receipts',{user_id:s.profile.user_id},'read_at'),s.db.rpc('sec_dashboard_history',{p_assignment:selected}),allRows(s.db,'sec_monthly_reports',{person_id:s.profile.person_id,department_id:s.profile.primary_department!},'published_at')]):[[],[],[],{data:emptyDashboardHistory,error:null},[]];
   failDB(history.error);const{content,...historyView}=history.data as DashboardHistory;
   const viewReports=content?.reports??reports,viewWeekly=content?.weekly??weekly;
   const viewPremiums=content?.premiumRows??dashboardPremiumRows(activeAssignmentRows(premiumRows,assignments) as unknown as Parameters<typeof ownPremiumHistory>[0],historyView.historyScope,selected??'');
   const rankings=Object.fromEntries(await Promise.all([...new Set(viewReports.map(r=>String(r.month)))].map(async month=>{if(historyView.historyScope==='assignment')return[month.slice(0,7),pendingMarketRanking()];const{data,error}=await s.db.rpc('sec_own_rank',{p_assignment:selected,p_month:month});failDB(error);return[month.slice(0,7),data];})));
   send(res,200,{profile:s.profile,assignments:matching,selectedAssignment:selected,reports:await reportComments(s,selected,viewReports),weekly:viewWeekly,salesRaces:await salesRacesFor(selected,calendarDay),read,...historyView,...(content?{marketLineage:content.marketLineage}:{}),premiumHistory:ownPremiumHistory(viewPremiums as unknown as Parameters<typeof ownPremiumHistory>[0],s.profile.person_id,s.profile.primary_department!),rankings,calendarDay,realCalendarDay,testReplay:calendarDay!==realCalendarDay});return;
  }
  if(route==='/read'&&method==='POST'){const b=await json(req);if(typeof b.reportId!=='string')throw new APIError(400,'Bericht fehlt.');if(s.profile.is_test){const{data,error}=await s.db.rpc('sec_read_presentation',{p_report:b.reportId});failDB(error);if(data){send(res,200,{ok:true});return;}}const{error}=await s.db.from('sec_read_receipts').upsert({user_id:s.profile.user_id,report_id:b.reportId,read_at:new Date().toISOString()});failDB(error);send(res,200,{ok:true});return;}
  if(route==='/privacy/requests'&&method==='GET'){send(res,200,{requests:await allRows(s.db,'sec_privacy_requests',s.profile.role==='sec'?{user_id:s.profile.user_id}:{},'created_at')});return;}
  if(route==='/privacy/requests'&&method==='POST'){
   const b=await json(req);if(!['access','correction','erasure','restriction','objection','portability'].includes(String(b.kind))||typeof b.message!=='string'||b.message.length>4000)throw new APIError(400,'Art und Nachricht prüfen.');
   const{data,error}=await s.db.from('sec_privacy_requests').insert({user_id:s.profile.user_id,person_id:s.profile.person_id,department_id:s.profile.primary_department,kind:b.kind,message:b.message}).select().single();failDB(error);send(res,201,{request:data});return;
  }
  if(route==='/privacy/export'&&method==='GET'){
   const filters=s.profile.person_id?{person_id:s.profile.person_id}:null;
   const[reports,weekly,assignments]=filters?await Promise.all([allRows(s.db,'sec_monthly_reports',filters,'published_at'),allRows(s.db,'sec_weekly_snapshots',filters,'published_at'),allRows(s.db,'sec_assignments',filters,'created_at')]):[[],[],[]];
   const requests=await allRows(s.db,'sec_privacy_requests',{user_id:s.profile.user_id},'created_at');
   const[evidence,historyRules]=await Promise.all([s.db.rpc('sec_own_point_evidence'),s.db.rpc('sec_history_rules')]);failDB(evidence.error);failDB(historyRules.error);
   send(res,200,{exportedAt:new Date().toISOString(),profile:s.profile,assignments,reports:await reportComments(s,null,reports),weekly,requests,historicalPointEvidence:evidence.data,historyRules:historyRules.data});return;
  }
  admin(s);
  if(route==='/admin/history/rules'&&method==='GET'){
   if(s.profile.role!=='app_admin')throw new APIError(403,'Nur die App-Administration darf historische Zuordnungen verwalten.','FORBIDDEN');
   const person=url.searchParams.get('personId');if(!person||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(person))throw new APIError(400,'Bitte eine gültige Person auswählen.');
   const{data,error}=await s.db.rpc('sec_history_rules',{p_person:person});failDB(error);send(res,200,data);return;
  }
  if((route==='/admin/history/scope'||route==='/admin/history/absence')&&method==='POST'){
   if(s.profile.role!=='app_admin')throw new APIError(403,'Nur die App-Administration darf bestätigte Historienregeln ändern.','FORBIDDEN');
   const b=await json(req);if(typeof b.personId!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b.personId)||!['HE','DA','IM','LH'].includes(String(b.department))||typeof b.note!=='string'||!b.note.trim()||b.note.length>1000)throw new APIError(400,'Person, Division und Bestätigung prüfen.');
   admin(s,String(b.department));
   if(route==='/admin/history/scope'){
    if(!['division','assignment'].includes(String(b.scope)))throw new APIError(400,'Bitte einen gültigen Umfang auswählen.');
    const{data,error}=await s.db.rpc('sec_set_dashboard_history_rule',{p_person:b.personId,p_department:b.department,p_scope:b.scope,p_note:b.note});failDB(error);send(res,200,data);return;
   }
   if(typeof b.fromMonth!=='string'||typeof b.throughMonth!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(b.fromMonth)||!/^\d{4}-(0[1-9]|1[0-2])$/.test(b.throughMonth))throw new APIError(400,'Bitte Beginn und Ende als Monat angeben.');
   const{data,error}=await s.db.rpc('sec_confirm_level_absence',{p_person:b.personId,p_department:b.department,p_from:b.fromMonth+'-01',p_through:b.throughMonth+'-01',p_note:b.note});failDB(error);send(res,200,data);return;
  }
  if(route==='/admin/import-staffing'&&method==='GET'){
   const ctx=context({group:url.searchParams.get('group'),month:url.searchParams.get('month'),asOf:url.searchParams.get('asOf'),phase:url.searchParams.get('phase')});admin(s,ctx.group);
   const evidence=await storedStaffing(s,ctx),permitted=s.profile.role==='app_admin'?['HE','IM']:s.profile.department_ids;
   send(res,200,{markets:staffingOverview(evidence,ctx.asOf,permitted)});return;
  }
  if(route==='/admin/roster'&&method==='GET'){
   const stored=await allRows(s.db,'sec_roster_entries',{},'imported_at');
   const rows=['HE','DA','IM','LH','ST'].flatMap(group=>rosterForMonth(stored as RosterEntry[],group,today().slice(0,7)));
   send(res,200,{count:rows.length,linked:rows.filter(r=>r.person_id!==null).length,sourceMonth:rows.map(r=>String(r.source_month)).sort().at(-1)??null});return;
  }
  if(route==='/admin/roster'&&method==='POST'){
   if(s.profile.role!=='app_admin')throw new APIError(403,'Nur die App-Administration darf die Referenzliste aktualisieren.','FORBIDDEN');
   const month=url.searchParams.get('month')??'';
   if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month>today().slice(0,7))throw new APIError(400,'Bitte den gültigen Stand der Personenliste als Monat angeben.');
   const filename=decodeURIComponent(String(req.headers['x-file-name']??''));
   const bytes=await body(req,30*1024*1024);const roster=parseRoster(readWorkbook(bytes,filename));
   if(roster.issues.length){send(res,422,{error:'Bitte die Excel-Liste korrigieren: '+roster.issues.slice(0,5).map(i=>'Zeile '+i.row+', '+i.field+': '+i.message).join(' '),issues:roster.issues,headers:roster.headers,count:roster.records.length});return;}
   if(!roster.records.length)throw new APIError(400,'Die Referenzliste enthält keine Personenzeilen.');
   const{data,error}=await s.db.rpc('sec_import_roster',{p_rows:roster.records,p_source_hash:createHash('sha256').update(bytes).digest('hex'),p_source_month:month});failDB(error);
   send(res,200,{...data,headers:roster.headers});return;
  }
  if(route==='/admin/accounts'&&method==='GET'){send(res,200,{accounts:await allRows(s.db,'sec_accounts',{},'created_at')});return;}
  const resetMatch=route.match(/^\/admin\/accounts\/([0-9a-f-]{36})\/reset-password$/);
  if(resetMatch&&method==='POST'){
   if(resetMatch[1]===s.profile.user_id)throw new APIError(400,'Dein eigenes Passwort bitte unter Mein Konto ändern.');
   const{error}=await s.db.rpc('sec_reset_access',{p_user:resetMatch[1]});failDB(error);
   const password=randomBytes(18).toString('base64url')+'aA9!';const changed=await authAdmin.auth.admin.updateUserById(resetMatch[1],{password});
   if(changed.error)throw new APIError(400,'Passwort konnte nicht zurückgesetzt werden.');
   send(res,200,{initialPassword:password});return;
  }
  if(route==='/admin/security'&&method==='GET'){const{data,error}=await s.db.from('sec_security_settings').select('*').single();failDB(error);send(res,200,{settings:data,retention:await allRows(s.db,'sec_retention_policies',{},'category'),holds:await allRows(s.db,'sec_legal_holds')});return;}
  if(route==='/admin/security'&&method==='POST'){const b=await json(req);const{error}=await s.db.rpc('sec_set_security',{p_require_mfa:b.requireAdminMfa===true});failDB(error);send(res,200,{ok:true});return;}
  if(route==='/admin/retention'&&method==='POST'){const b=await json(req);const{error}=await s.db.rpc('sec_retention_policy',{p_category:b.category,p_months:b.months,p_basis:b.basis});failDB(error);send(res,200,{ok:true});return;}
  if(route==='/admin/holds'&&method==='POST'){const b=await json(req);const{error}=await s.db.rpc('sec_legal_hold',{p_person:b.personId??null,p_department:b.department??null,p_reason:b.reason??'',p_release:b.releaseId??null});failDB(error);send(res,200,{ok:true});return;}
  if(route==='/admin/people'&&method==='GET'){send(res,200,{people:await allRows(s.db,'sec_people',{},'created_at'),assignments:await allRows(s.db,'sec_assignments',{},'created_at')});return;}
  if(route==='/admin/accounts'&&method==='POST'){
   const b=await json(req);const role=b.role??'sec';const departments=b.department_ids;
   if(typeof b.email!=='string'||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(b.email)||!Array.isArray(departments)||!departments.every(x=>['HE','DA','IM','LH','ST'].includes(String(x)))||!['sec','department_admin','app_admin','supervisor'].includes(String(role)))throw new APIError(400,'Kontodaten prüfen.');
   if(s.profile.role!=='app_admin'&&(role!=='sec'||departments.some(d=>!s.profile.department_ids.includes(String(d)))))throw new APIError(403,'Rolle oder Bereich nicht freigegeben.');
   const password=randomBytes(18).toString('base64url')+'aA9!';const created=await authAdmin.auth.admin.createUser({email:b.email,password,email_confirm:true});
   if(created.error||!created.data.user)throw new APIError(400,'Konto konnte nicht erstellt werden. Prüfe, ob die E-Mail schon verwendet wird.');
   const{data,error}=await s.db.rpc('sec_manage_account',{p_user_id:created.data.user.id,p_profile:{display_name:String(b.display_name??''),role,department_ids:departments,primary_department:b.primary_department??null,setting:b.setting??'full',person_id:b.person_id??null}});
   if(error){await authAdmin.auth.admin.deleteUser(created.data.user.id);failDB(error);}
   send(res,201,{account:data,initialPassword:password});return;
  }
  const accountMatch=route.match(/^\/admin\/accounts\/([0-9a-f-]{36})$/);
  if(accountMatch&&method==='PATCH'){
   const b=await json(req);const allowed=['display_name','role','department_ids','primary_department','setting','person_id','active'];const profile=Object.fromEntries(Object.entries(b).filter(([k])=>allowed.includes(k)));
   const{data,error}=await s.db.rpc('sec_manage_account',{p_user_id:accountMatch[1],p_profile:profile});failDB(error);send(res,200,{account:data});return;
  }
  if(route==='/admin/data'&&method==='GET'){
   const department=url.searchParams.get('department')??undefined;if(department)admin(s,department);
   const filter:Record<string,string>=department?{department_id:department}:{};
   const[reports,weekly,imports,configurations,people,assignments]=await Promise.all([allRows(s.db,'sec_monthly_reports',filter,'published_at'),allRows(s.db,'sec_weekly_snapshots',filter,'published_at'),allRows(s.db,'sec_imports',filter,'created_at'),allRows(s.db,'sec_config_versions',filter,'created_at'),allRows(s.db,'sec_people',{},'created_at'),allRows(s.db,'sec_assignments',filter,'created_at')]);
   const periodRows=await allRows(s.db,'sec_import_rows',{},'id','import_id,period:normalized->targetPeriod');
   const periods=Map.groupBy(periodRows,r=>String(r.import_id));
   const versions=imports.map(batch=>{const values=(periods.get(String(batch.id))??[]).map(r=>readTargetPeriod(r.period));const first=values[0];return first&&values.every(p=>p?.from===first.from&&p.through===first.through)?{...batch,targetPeriod:first}:batch;});
   const reference=await allRows(s.db,'sec_roster_entries',{},'imported_at');
   const visibleAssignments=activeAssignments(assignments),visibleReports=activeAssignmentRows(reports,assignments),visibleWeekly=activeAssignmentRows(weekly,assignments);
   send(res,200,{reports:visibleReports,weekly:correctedWeeklyScope(visibleWeekly as unknown as Parameters<typeof correctedWeeklyScope>[0],visibleAssignments as unknown as Parameters<typeof correctedWeeklyScope>[1],reference as RosterEntry[]),imports:versions,configurations,people,assignments:visibleAssignments});return;
  }
  if(route==='/admin/configurations'&&method==='POST'){
   const b=await json(req);admin(s,String(b.department));const definition=b.definition as {metrics?:AdminMetric[]}|undefined;
   if(!definition||!Array.isArray(definition.metrics)||!definition.metrics.every(m=>typeof m.id==='string'&&/^[a-z0-9][a-z0-9-]{0,80}$/i.test(m.id)&&typeof m.label==='string'&&m.label.trim()&&['Stück','€','%'].includes(m.unit)&&(m.weight===null||Number.isFinite(m.weight)&&m.weight>=0&&m.weight<=100)))throw new APIError(400,'KPI-Konfiguration prüfen.');
   const ids=new Set<string>();const weights=new Map<string,number>();
   for(const metric of definition.metrics){if(ids.has(metric.id))throw new APIError(400,'KPI-IDs müssen eindeutig sein.');ids.add(metric.id);if(metric.active){if(metric.weight===null)throw new APIError(400,'Aktive Gewichte zuerst klären.');weights.set(metric.block,(weights.get(metric.block)??0)+metric.weight);}}
   if(!weights.size||[...weights.values()].some(total=>Math.abs(total-100)>.00001))throw new APIError(400,'Aktive Gewichte müssen je Block 100 % ergeben.');
   const{data,error}=await s.db.rpc('sec_save_config',{p_department:b.department,p_setting:b.department==='DA'?b.setting??'full':'full',p_month:b.effectiveFrom??String(b.month)+'-01',p_definition:definition,p_note:b.note??''});failDB(error);send(res,201,{configuration:data});return;
  }
  if(route==='/admin/audit'&&method==='GET'){send(res,200,{events:await allRows(s.db,'sec_audit_events',{},'created_at')});return;}
  if(route==='/imports/preview'&&method==='POST'){
   const filename=decodeURIComponent(String(req.headers['x-file-name']??''));const bytes=await body(req,30*1024*1024);const sheets=readWorkbook(bytes,filename);
   const salesRace=readSalesRace(sheets,filename);
   for(const[id,p]of previews)if(p.expires<Date.now())previews.delete(id);
   for(const[id,p]of previews)if(p.owner===s.profile.user_id)previews.delete(id);
   if(previews.size>=10)throw new APIError(429,'Importvorschau ist ausgelastet. Bitte später erneut versuchen.');
   if(salesRace){
    // "Type: Sales Race": its own import path. It never becomes a weekly tracker stand.
    if(salesRace.race)admin(s,salesRace.race.department);else admin(s);
    if(previews.size>=10)throw new APIError(429,'Importvorschau ist ausgelastet. Bitte später erneut versuchen.');
    const id=randomUUID(),hash=createHash('sha256').update(bytes).digest('hex');previews.set(id,{owner:s.profile.user_id,filename,hash,sheets:[],salesRace,expires:Date.now()+20*60000});
    setTimeout(()=>previews.delete(id),20*60000).unref();
    const issues=[...salesRace.issues];const race=salesRace.race;
    if(race&&race.asOf>today())issues.push({row:9,column:'B',message:'Der Datenstand liegt in der Zukunft und kann noch nicht veröffentlicht werden.'});
    if(issues.length!==salesRace.issues.length)previews.get(id)!.salesRace={...salesRace,issues};
    const assignments=race?activeAssignments(await allRows(s.db,'sec_assignments',{},'created_at')):[];
    const stored=race?await s.db.from('sec_sales_races').select('as_of,published_at,status,source_hash').eq('department_id',race.department).eq('race_key',race.raceKey).order('as_of',{ascending:false}).order('published_at',{ascending:false}).limit(1):null;
    const previous=stored&&!stored.error?(stored.data??[])[0]:null;
    send(res,200,{previewId:id,filename,kind:'sales-race',detectedGroup:race?.department??null,sourceMonths:[],sourceAsOf:race?.asOf??null,sheets:[],preferredSheet:salesRace.sheet,
     salesRace:{sheet:salesRace.sheet,issues,race,coverage:race?raceCoverage(race,assignments as unknown as {department_id:string;market:string}[]):null,
      previous:previous?{asOf:previous.as_of,publishedAt:previous.published_at,status:previous.status,sameFile:previous.source_hash===hash}:null}});return;
   }
   const pivot=sheets.find(v=>v.name.replace(/[\s_-]/g,'').toLowerCase()==='pivotliste');const detected=pivot?detectClosingGroup(filename,pivot):filename.match(/^(HE|HA|DA|IM|LH|ST)\b/i)?.[1].toUpperCase().replace('HA','DA');
   if(detected)admin(s,detected);
   const id=randomUUID();previews.set(id,{owner:s.profile.user_id,filename,hash:createHash('sha256').update(bytes).digest('hex'),sheets,expires:Date.now()+20*60000});
   setTimeout(()=>previews.delete(id),20*60000).unref();
   const period=sourcePeriod(pivot??sheets[0]);
   const monthColumn=pivot?.columns.find(c=>/^monat$/i.test(c.label.trim()))?.key??'M';
   const sourceMonths=pivot?[...new Set(pivot.data?.map(r=>excelMonth(r.cells[monthColumn]?.value??null,pivot.date1904)).filter(Boolean))].sort():sourceCampaignMonth(sheets[0])?[sourceCampaignMonth(sheets[0])]:period?[period.month]:[];
   send(res,200,{previewId:id,filename,detectedGroup:detected??null,sourceMonths,sourceAsOf:period?.asOf??null,sourceTargetPeriod:pivot?null:sourceTargetPeriod(sheets[0]),sheets:sheets.map(({allRows,data,...v})=>v),preferredSheet:pivot?.name??sheets[0]?.name});return;
  }
  const raceMatch=route.match(/^\/sales-races\/([0-9a-f-]{36})\/publish$/);
  if(raceMatch&&method==='POST'){
   const p=previews.get(raceMatch[1]);
   if(!p||p.owner!==s.profile.user_id||p.expires<Date.now()||!p.salesRace)throw new APIError(404,'Importvorschau ist abgelaufen. Datei erneut wählen.');
   const race=p.salesRace.race;if(!race||p.salesRace.issues.length)throw new APIError(400,'Die Sales-Race-Datei enthält Fehler. Zuerst die Hinweise beheben.','IMPORT_INVALID');
   admin(s,race.department);if(race.asOf>today())throw new APIError(400,'Zukünftige Datenstände können nicht veröffentlicht werden.');
   const{data,error}=await s.db.rpc('sec_publish_sales_race',{p_race:{...race,filename:p.filename,sourceHash:p.hash}});failDB(error);
   send(res,200,{salesRace:{id:data.id,department:data.department_id,name:data.name,asOf:data.as_of,publishedAt:data.published_at,status:data.status,markets:race.markets.length}});return;
  }
  if(route==='/admin/sales-races'&&method==='GET'){
   const rows=await allRows(s.db,'sec_sales_races',{},'published_at','id,department_id,name,race_key,starts_on,ends_on,data_from,as_of,source_updated_at,progress,categories,markets,status,published_at,filename');
   const day=today(),latest=new Map<string,Record<string,unknown>>();
   for(const row of [...rows].sort((a,b)=>String(b.as_of).localeCompare(String(a.as_of))||String(b.published_at).localeCompare(String(a.published_at))))if(!latest.has(row.department_id+'|'+row.race_key))latest.set(row.department_id+'|'+row.race_key,row);
   const visible=new Set(currentRaces(rows as unknown as StoredSalesRace[],day).map(r=>r.id));
   send(res,200,{calendarDay:day,races:[...latest.values()].map(r=>({id:r.id,department:r.department_id,name:r.name,raceKey:r.race_key,startsOn:r.starts_on,endsOn:r.ends_on,asOf:r.as_of,publishedAt:r.published_at,status:r.status,filename:r.filename,markets:(r.markets as unknown[]).length,visible:visible.has(String(r.id))})).sort((a,b)=>String(b.endsOn).localeCompare(String(a.endsOn)))});return;
  }
  if(route==='/admin/sales-races/hide'&&method==='POST'){
   const b=await json(req);if(!['HE','IM'].includes(String(b.department))||typeof b.raceKey!=='string'||!b.raceKey||b.raceKey.length>200)throw new APIError(400,'Sales Race auswählen.');
   admin(s,String(b.department));const{data,error}=await s.db.rpc('sec_hide_sales_race',{p_department:b.department,p_race_key:b.raceKey});failDB(error);send(res,200,{hidden:data});return;
  }
  const importMatch=route.match(/^\/imports\/([0-9a-f-]{36})\/(validate|stage)$/);
  if(importMatch&&method==='POST'){
   const b=await json(req);const p=previews.get(importMatch[1]);
   if(!p||p.owner!==s.profile.user_id||p.expires<Date.now())throw new APIError(404,'Importvorschau ist abgelaufen. Datei erneut wählen.');
   if(p.salesRace)throw new APIError(400,'Sales-Race-Dateien werden separat veröffentlicht, nicht als Wochenstand.','SALES_RACE_FILE');
   const ctx=context(b);admin(s,ctx.group);const config=await configFor(s,ctx,b.configId);const sheet=p.sheets.find(v=>v.name===b.sheet);
   if(!sheet)throw new APIError(400,'Arbeitsblatt fehlt.');
   const detected=detectClosingGroup(p.filename,sheet);if(detected&&detected!==ctx.group)throw new APIError(400,'Obergruppe passt nicht zur Datei.');
   const pivot=sheet.name.replace(/[\s_-]/g,'').toLowerCase()==='pivotliste';
   const mappings=Array.isArray(b.mappings)?b.mappings as SourceColumnMapping[]:pivot?privacyMappings(closingMappings(sheet,ctx.group,ctx.metrics)):weeklyMappings(sheet,ctx);
   if(b.personMatches!==undefined&&(typeof b.personMatches!=='object'||b.personMatches===null||Array.isArray(b.personMatches)||Object.entries(b.personMatches).some(([k,v])=>!/^\d+$/.test(k)||!(typeof v==='string'||Array.isArray(v)&&v.length>0&&v.length<=10&&v.every(id=>typeof id==='string'&&(id===''||/^[0-9a-f-]{36}$/.test(id)))))))throw new APIError(400,'Personenzuordnung prüfen.');
   const[people,assignments,roster,previous]=await Promise.all([allRows(s.db,'sec_people'),allRows(s.db,'sec_assignments'),allRows(s.db,'sec_roster_entries',{},'imported_at'),storedStaffing(s,ctx)]);
   const result=prepareImport(sheet,mappings,ctx,people as ImportPerson[],assignments as ImportAssignment[],(b.personMatches??{}) as PersonChoices,roster as RosterEntry[],previous,s.profile.role==='app_admin'?['HE','IM']:s.profile.department_ids);
   if(importMatch[2]==='validate'){send(res,200,{issues:result.issues,count:result.records.length,otherMonths:result.otherMonths,skipped:result.skipped,skippedUnstaffed:result.skippedUnstaffed,skippedManual:result.skippedManual,specialValues:result.specialValues,mappings,configurationVersion:ctx.configurationVersion,identityMatches:result.identityMatches,unresolvedCount:result.unresolvedCount,people:importPeopleOptions(people as ImportPerson[],assignments as ImportAssignment[],roster as RosterEntry[],ctx),personSelection:{group:ctx.group,setting:ctx.setting,month:ctx.month,phase:ctx.phase,sourceMonth:rosterForMonth(roster as RosterEntry[],ctx.group,ctx.month)[0]?.source_month??null}});return;}
   if(result.issues.length||!result.records.length)throw new APIError(400,'Import enthält Fehler oder offene Personenzuordnungen. Zuerst prüfen.','IMPORT_INVALID');
   const contract:unknown[]=[p.hash,ctx,privacyMappings(mappings),sheet.name];
   if(result.records.some(r=>{const original=result.sourceRecords.find(v=>v.row===r.row);return original?.externalId!==r.externalId||original?.market!==r.market;}))contract.push(result.records.map(r=>[r.row,r.externalId,r.market]));
   if(result.skippedRows.length)contract.push({excludedRows:exclusionFingerprint(result.skippedRows)});
   contract.push({recipients:result.records.map(r=>[r.row,r.externalId,r.market,r.normalized.groupId,r.normalized.sourceGroup??null]).sort()});
   if(result.records.some(r=>r.normalized.staffing))contract.push({staffing:result.records.map(r=>[r.row,r.normalized.staffing??null]).sort()});
   if(result.identityMatches.some(m=>m.method==='roster'))contract.push({roster:roster.map(r=>[r.id,r.source_hash,r.person_id]).sort()});
   const fingerprint=createHash('sha256').update(JSON.stringify(contract)).digest('hex');
   const{data,error}=await s.db.rpc('sec_stage_import',{p_department:ctx.group,p_month:ctx.month+'-01',p_phase:ctx.phase,p_as_of:ctx.asOf,p_fingerprint:fingerprint,p_filename:p.filename,p_sheet:sheet.name,p_mapping:privacyMappings(mappings),p_config:config?.id??null,p_rows:result.records});failDB(error);send(res,201,{import:data});return;
  }
  const publishMatch=route.match(/^\/imports\/([0-9a-f-]{36})\/publish$/);
  if(publishMatch&&method==='POST'){const{data,error}=await s.db.rpc('sec_publish_import',{p_import:publishMatch[1]});failDB(error);send(res,200,{import:data});return;}
  const rejectMatch=route.match(/^\/imports\/([0-9a-f-]{36})\/reject$/);
  if(rejectMatch&&method==='POST'){const{error}=await s.db.rpc('sec_reject_import',{p_import:rejectMatch[1]});failDB(error);send(res,200,{ok:true});return;}
  const requestMatch=route.match(/^\/privacy\/requests\/([0-9a-f-]{36})$/);
  if(requestMatch&&method==='PATCH'){const b=await json(req);const{data,error}=await s.db.rpc('sec_resolve_privacy',{p_request:requestMatch[1],p_status:b.status,p_response:b.response,p_identity_checked:b.identityChecked===true});failDB(error);send(res,200,{request:data});return;}
  throw new APIError(404,'Nicht gefunden.');
 }catch(error){if(error instanceof APIError)send(res,error.status,{error:error.message,code:error.code});else{console.error('Request failed',{method,route,errorType:error instanceof Error?error.name:'unknown'});send(res,400,{error:error instanceof Error?error.message:'Anfrage fehlgeschlagen.',code:'REQUEST_FAILED'});}}
});
server.requestTimeout=30000;server.headersTimeout=10000;
server.listen(Number(process.env.PORT??4320),process.env.HOST??'127.0.0.1',()=>console.log('SEC Backend ready on port '+(process.env.PORT??4320)));

