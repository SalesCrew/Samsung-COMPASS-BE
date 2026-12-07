import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {recoveryWindowOpen,validNewPassword,RECOVERY_WINDOW_SECONDS} from '../src/recovery.ts';
import {supervisorRouteAllowed} from '../src/access.ts';

const token=claims=>['e30',Buffer.from(JSON.stringify(claims)).toString('base64url'),'sig'].join('.');
const now=1796665668;

test('a fresh session from the e-mailed recovery link may set a new password',()=>{
 // Observed on production Auth (07.12.2026): verifyOtp({type:'recovery'}) issues amr [{method:'otp'}], aal1.
 assert(recoveryWindowOpen(token({amr:[{method:'otp',timestamp:now}],aal:'aal1'}),now));
 assert(recoveryWindowOpen(token({amr:[{method:'recovery',timestamp:now-60}]}),now));
 // After the second factor the recovery method stays recorded next to TOTP.
 assert(recoveryWindowOpen(token({amr:[{method:'totp',timestamp:now},{method:'otp',timestamp:now-120}],aal:'aal2'}),now));
 assert(recoveryWindowOpen(token({amr:[{method:'otp',timestamp:now-RECOVERY_WINDOW_SECONDS}]}),now));
});

test('a normal password login or an old recovery session cannot skip the current password',()=>{
 assert.equal(recoveryWindowOpen(token({amr:[{method:'password',timestamp:now}]}),now),false);
 assert.equal(recoveryWindowOpen(token({amr:[{method:'otp',timestamp:now-RECOVERY_WINDOW_SECONDS-1}]}),now),false);
 assert.equal(recoveryWindowOpen(token({amr:[{method:'otp',timestamp:now+3600}]}),now),false);
 assert.equal(recoveryWindowOpen(token({amr:[{method:'otp',timestamp:String(now)}]}),now),false);
 assert.equal(recoveryWindowOpen(token({}),now),false);
 assert.equal(recoveryWindowOpen('not-a-token',now),false);
});

test('new passwords follow the existing 12–128 character rule',()=>{
 assert(validNewPassword('x'.repeat(12)));assert(validNewPassword('x'.repeat(128)));
 for(const value of ['x'.repeat(11),'x'.repeat(129),undefined,null,123456789012])assert.equal(validNewPassword(value),false);
});

test('supervisors may finish their own password recovery',()=>{
 assert(supervisorRouteAllowed('/auth/recovery-password','POST'));
 assert.equal(supervisorRouteAllowed('/auth/recovery-password','GET'),false);
});

test('the recovery route stays behind the session, MFA and recovery checks and revokes all sessions',async()=>{
 const server=await readFile(new URL('../src/server.ts',import.meta.url),'utf8');
 const at=label=>{const i=server.indexOf(label);assert(i>0,label);return i;};
 const route=at("route==='/auth/recovery-password'");
 assert(at('const s=await session(req);')<route);
 assert(at("if(status.data?.mfaRequired)throw")<route);
 const body=server.slice(route,server.indexOf("route==='/auth/password'",route));
 assert.match(body,/recoveryWindowOpen\(s\.token\)/);
 assert.match(body,/validNewPassword\(b\.newPassword\)/);
 assert.match(body,/must_change_password:false/);
 assert.match(body,/account\.password_recovered/);
 assert.match(body,/signOut\(s\.token,'global'\)/);
 assert.doesNotMatch(body,/currentPassword/);
});
