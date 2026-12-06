// นำ URL จากการ Deploy Google Apps Script แบบ HTTPS มาใส่แยก UAT / Production
const ENV_CONFIG = {
  uat: {
    url: 'https://script.google.com/macros/s/REPLACE_WITH_UAT_DEPLOY_ID/exec'
  },
  production: {
    url: 'https://script.google.com/macros/s/REPLACE_WITH_PROD_DEPLOY_ID/exec'
  }
};
