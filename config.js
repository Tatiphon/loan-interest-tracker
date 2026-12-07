// นำ URL จากการ Deploy Google Apps Script แบบ HTTPS มาใส่แยก UAT / Production
const ENV_CONFIG = {
  uat: {
    url: 'https://script.google.com/macros/s/AKfycbxJ-OqWuvddKwQnMXLxIhSS55pnwqrrQHmZP1qtkKy2KyKfOlb32G_3MFKTWxsat9SI/exec'
  },
  production: {
    url: 'https://script.google.com/macros/s/AKfycbxZs2Gg-gNd5YYw9frYYvL8WIRWoihwdKZSji7CuJg_eZQ6TSAlS0a8urRJZvoI0HI/exec'
  }
};
