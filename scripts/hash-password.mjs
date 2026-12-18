// بيطلع ADMIN_PASSWORD_HASH من الباسورد اللي تختاره.
//   node scripts/hash-password.mjs "كلمة السر"
import { hashPassword } from '../src/tokens.js';

const password = process.argv[2];
if (!password) {
  console.error('الاستخدام: node scripts/hash-password.mjs "كلمة السر"');
  process.exit(1);
}
console.log(hashPassword(password));
