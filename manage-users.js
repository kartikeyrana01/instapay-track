#!/usr/bin/env node
// Manage dashboard logins (stored in team-logins.json, which is git-ignored).
//
//   node manage-users.js add <email> "<Full Name>"   add a member (asks for password)
//   node manage-users.js passwd <email>              change a member's password
//   node manage-users.js remove <email>              remove a member (logs them out)
//   node manage-users.js list                        show all members
//   node manage-users.js env                         print the TEAM_LOGINS value for Vercel

const auth = require('./auth');

function askHidden(question) {
  // Non-interactive use (scripts/CI): take the password from an env var.
  if (process.env.INSTAPAY_PASSWORD) return Promise.resolve(process.env.INSTAPAY_PASSWORD);

  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stdout.write(question);
    let input = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (ch) => {
      if (ch === '\r' || ch === '\n' || ch === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        resolve(input);
      } else if (ch === '\u0003') {
        process.stdout.write('\n');
        process.exit(1);
      } else if (ch === '\u0008' || ch === '\u007f') {
        if (input.length) {
          input = input.slice(0, -1);
          process.stdout.write('\b \b');
        }
      } else {
        input += ch;
        process.stdout.write('*'.repeat(ch.length));
      }
    };
    stdin.on('data', onData);
  });
}

async function askNewPassword() {
  const pass = await askHidden('Password (min 8 characters): ');
  if (pass.length < 8) {
    console.error('Password must be at least 8 characters.');
    process.exit(1);
  }
  if (!process.env.INSTAPAY_PASSWORD) {
    const again = await askHidden('Type the password again: ');
    if (again !== pass) {
      console.error('Passwords do not match.');
      process.exit(1);
    }
  }
  return pass;
}

async function main() {
  const [cmd, emailArg, ...nameParts] = process.argv.slice(2);
  const email = (emailArg || '').trim().toLowerCase();
  const data = auth.readLoginsFile();
  const existing = data.users.find(u => u.email.toLowerCase() === email);

  switch (cmd) {
    case 'add': {
      if (!email || !email.includes('@')) return usage('Give a valid email.');
      if (existing) return usage(`${email} already exists. Use "passwd" to change the password.`);
      const name = nameParts.join(' ').trim();
      const hash = auth.hashPassword(await askNewPassword());
      data.users.push({ email, name, hash });
      auth.writeLoginsFile(data);
      console.log(`Added ${email}${name ? ` (${name})` : ''}.`);
      break;
    }
    case 'passwd': {
      if (!existing) return usage(`${email || '(no email)'} not found.`);
      existing.hash = auth.hashPassword(await askNewPassword());
      auth.writeLoginsFile(data);
      console.log(`Password changed for ${email}. Everyone has to log in again.`);
      break;
    }
    case 'remove': {
      if (!existing) return usage(`${email || '(no email)'} not found.`);
      data.users = data.users.filter(u => u !== existing);
      auth.writeLoginsFile(data);
      console.log(`Removed ${email}. They can no longer open the dashboard.`);
      break;
    }
    case 'list': {
      if (!data.users.length) console.log('No members yet. Add one with: node manage-users.js add <email> "<Name>"');
      data.users.forEach(u => console.log(`- ${u.email}${u.name ? `  (${u.name})` : ''}`));
      break;
    }
    case 'env': {
      // Paste this as the TEAM_LOGINS environment variable on Vercel.
      console.log(JSON.stringify(data));
      break;
    }
    default:
      usage();
  }
}

function usage(msg) {
  if (msg) console.error(msg + '\n');
  console.log(`Usage:
  node manage-users.js add <email> "<Full Name>"
  node manage-users.js passwd <email>
  node manage-users.js remove <email>
  node manage-users.js list
  node manage-users.js env`);
  process.exit(msg ? 1 : 0);
}

main();
