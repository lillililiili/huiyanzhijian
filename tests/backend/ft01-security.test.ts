import assert from 'node:assert/strict';
import test from 'node:test';
import {passwordProblem} from '../../apps/platform/modules/m00-identity/api';
import {clientAddress,fromTrustedProxy,LIMITS} from '../../apps/platform/infrastructure/device-rate';

test('FT01 password policy rejects guessable passwords and accepts strong ones',()=>{
 for(const weak of ['password1234','admin1234567','Admin12345678','aaaa1111bbbb','123456789012a','qwer1234qwer','short1'])assert.notEqual(passwordProblem(weak),'',weak);
 assert.match(passwordProblem('quality2026abc','quality'),/账号名/);
 for(const strong of ['Hy7#kLm2pQ9z','Huiyan2026!Line','Steel9Cable!x'])assert.equal(passwordProblem(strong,'admin'),'',strong);
});

test('FT01 client address uses X-Real-IP only from the trusted proxy',()=>{
 assert.equal(clientAddress('127.0.0.1','10.1.2.3','loopback'),'10.1.2.3');
 assert.equal(clientAddress('::ffff:127.0.0.1','10.1.2.4','loopback'),'10.1.2.4');
 assert.equal(clientAddress('203.0.113.9','10.1.2.3','loopback'),'203.0.113.9');
 assert.equal(clientAddress('172.18.0.5','10.1.2.3','loopback'),'172.18.0.5');
 assert.equal(clientAddress('172.18.0.5','10.1.2.3','private'),'10.1.2.3');
 assert.equal(clientAddress('127.0.0.1','not an ip','loopback'),'127.0.0.1');
 assert.equal(fromTrustedProxy('127.0.0.1','loopback'),true);
 assert.equal(fromTrustedProxy('203.0.113.9','private'),false);
 assert.equal(fromTrustedProxy('192.168.1.10','private'),true);
});

test('FT01 limits allow a busy office behind one proxy but lock a guessed account',()=>{
 assert.ok(LIMITS.ipInteractive>=20*100,'twenty people refreshing every few seconds share one proxy address');
 assert.ok(LIMITS.accountInteractive>=16*100&&LIMITS.sessionInteractive>=100,'sixteen office PCs on one shared login, each page refreshing every few seconds');
 assert.ok(LIMITS.loginPerAddress>=30);
 assert.ok(LIMITS.loginFailuresPerAccount<=10);
});
