import { StringDecoder } from 'string_decoder';
import { createAdminPasswordHash } from './passwordHash.js';

function readHiddenPassword(prompt) {
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== 'function') {
    throw new Error('Run this command in an interactive terminal or pipe one password through stdin.');
  }

  return new Promise((resolve, reject) => {
    let password = '';
    const decoder = new StringDecoder('utf8');

    function finish(error) {
      process.stdin.off('data', onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write('\n');
      if (error) reject(error);
      else resolve(password);
    }

    function onData(chunk) {
      for (const character of decoder.write(chunk)) {
        if (character === '\u0003') return finish(new Error('Password entry cancelled.'));
        if (character === '\r' || character === '\n') return finish();
        if (character === '\u007f' || character === '\b') {
          password = [...password].slice(0, -1).join('');
        } else if (character >= ' ') {
          password += character;
        }
      }
    }

    process.stdout.write(prompt);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', onData);
  });
}

async function readPipedPassword() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8').replace(/[\r\n]+$/, '');
}

const password = process.stdin.isTTY
  ? await readHiddenPassword('Admin password: ')
  : await readPipedPassword();

if (process.stdin.isTTY) {
  const confirmation = await readHiddenPassword('Confirm admin password: ');
  if (password !== confirmation) {
    throw new Error('Passwords do not match.');
  }
}

console.log(await createAdminPasswordHash(password));
