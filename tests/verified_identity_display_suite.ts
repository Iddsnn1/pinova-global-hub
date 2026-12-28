import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

async function run() {
  const app = await readFile(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.ok(!app.includes('Pi_Pioneer_01'), 'app must not seed a fabricated Pioneer username');
  assert.ok(!app.includes('user-uid-892341'), 'app must not seed a fabricated Pi UID');
  assert.ok(!app.includes('GD5X...PINOVA_KEY'), 'app must not seed a fabricated wallet address');
  assert.ok(!app.includes('return 250.00'), 'app must not seed a fabricated wallet balance');
  assert.ok(!app.includes("localStorage.setItem('pinova_user_balance'"), 'app must not persist a client-derived wallet balance');

  const profile = await readFile(new URL('../src/components/views/ProfileView.tsx', import.meta.url), 'utf8');
  assert.ok(profile.includes('Pi account not connected'), 'profile clearly identifies a disconnected account');
  assert.ok(profile.includes('Not returned by Pi SDK'), 'profile does not invent a Pi UID');
  assert.ok(profile.includes('PiNova has not loaded a verified wallet balance'), 'profile explains unavailable wallet balance');
  assert.ok(!profile.includes('250.00 π'), 'profile must not display a fabricated wallet balance');
  assert.ok(!profile.includes('PSTP Reputation Score: 98/100'), 'profile must not display an unsupported reputation score');
  assert.ok(!profile.includes('102 Innovation Drive'), 'profile must not seed a fabricated address');
  assert.ok(profile.includes("(['buyer', 'seller'] as UserRole[])"), 'client role switcher must not offer admin self-selection');
  assert.ok(!profile.includes("(['buyer', 'seller', 'admin'] as UserRole[])"), 'client role switcher must not expose an admin elevation option');
  assert.ok(profile.includes('Administrative permissions are assigned and checked by the server'), 'profile must clarify that navigation selection cannot grant administrative permissions');

  const connect = await readFile(new URL('../src/components/auth/ConnectPiButton.tsx', import.meta.url), 'utf8');
  assert.ok(!connect.includes('Pioneer-Verified'), 'Pi auth UI must not invent a verified UID');
  assert.ok(!connect.includes('Connected (Testnet)'), 'Pi auth UI must not claim a network without environment evidence');

  console.log('Verified identity and wallet display regression suite passed.');
}

run().catch((error) => {
  console.error('Verified identity and wallet display regression suite failed:', error);
  process.exitCode = 1;
});
