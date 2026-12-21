const { check, json } = require('../lib/http.js');

exports.handler = async event => check(event, 'GET', process.env.GEMINI_API_KEY) || json(200, { status: 'ready' });
