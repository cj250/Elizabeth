const test = require('node:test');
const assert = require('node:assert/strict');
const { extractWeatherLocation } = require('../lib/weather-location');

test('extracts a named city with an optional forecast time', () => {
  assert.equal(extractWeatherLocation("What's the weather in Kampala today?"), 'Kampala');
  assert.equal(extractWeatherLocation('Forecast for San Francisco tomorrow'), 'San Francisco');
  assert.equal(extractWeatherLocation('Weather in London for tomorrow, please'), 'London');
});

test('does not guess a location when none is specified', () => {
  assert.equal(extractWeatherLocation('Will it rain today?'), null);
  assert.equal(extractWeatherLocation('What is the weather like near me?'), null);
  assert.equal(extractWeatherLocation('How is the weather in my area?'), null);
  assert.equal(extractWeatherLocation('What is the weather in my town?'), null);
});
