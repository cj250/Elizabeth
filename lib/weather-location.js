const NON_LOCATIONS = new Set([
  'here',
  'there',
  'home',
  'my area',
  'my city',
  'my location',
  'my place',
  'my town',
  'my country',
  'the area',
  'the city',
  'the town',
  'near me'
]);

function extractWeatherLocation(message) {
  const match = message.match(
    /\b(?:in|for|at)\s+([\p{L}\p{M}'’-]+(?:\s+[\p{L}\p{M}'’-]+){0,4}?)(?=\s+(?:(?:for\s+)?(?:today|tonight|tomorrow|now|please|thanks)|this morning|this afternoon|this evening)\b|[,.!?;:]|$)/iu
  );
  if (!match) return null;

  const location = match[1].trim().replace(/\s+/g, ' ');
  return NON_LOCATIONS.has(location.toLowerCase()) ? null : location;
}

module.exports = { extractWeatherLocation };
