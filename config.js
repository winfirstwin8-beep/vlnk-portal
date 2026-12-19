/* Налаштування підключення. Заповніть після розгортання бекенду (див. ІНСТРУКЦІЯ.md). */
window.VLNK_CONFIG = {
  // Адреса вебзастосунку Apps Script (закінчується на /exec). Якщо порожня — її можна ввести на екрані входу.
  api: 'https://script.google.com/macros/s/AKfycbxpxED3ug2dEPem9MX7MFOXPEuzdrPHo6zrbPWBVxp3n8zi0cjTatIWrveInoc9TctX/exec',
  // Необовʼязково: OAuth Client ID для кнопки «Увійти через Google». Без нього вхід — за email + PIN.
  googleClientId: '',
  // Сервер даних: 'gas' — Google Apps Script (як зараз), 'm365' — Microsoft 365 / SharePoint. Пристрій можна перемкнути в Налаштування → Microsoft 365.
  // На GitHub Pages — Google (Apps Script); на власному сервері Cloudflare — 'cf' (вхід через Google / Microsoft, дані в D1, файли в R2).
  backend: /github\.io$/.test(location.hostname) ? 'gas' : 'cf',
  // назва порталу: на новому ресурсі (Cloudflare) — «Портал ВЛНК+»
  appName: /github\.io$/.test(location.hostname) ? 'Портал ВЛНК' : 'Портал ВЛНК+',
  // старий Google-портал (для перенесення даних на Cloudflare)
  gasApi: 'https://script.google.com/macros/s/AKfycbxpxED3ug2dEPem9MX7MFOXPEuzdrPHo6zrbPWBVxp3n8zi0cjTatIWrveInoc9TctX/exec',
  m365: {
    tenant: '60c90dc4-2c12-4a20-ace8-b478f9616448',          // Directory (tenant) ID
    clientId: '79058944-feaa-4f19-8362-9d6b998cf1e6',                                           // Application (client) ID — від ІТ-служби після реєстрації застосунку
    site: 'https://cloudtsoua.sharepoint.com/teams/vlnk'      // сайт SharePoint «ВЛНК»
  }
};
