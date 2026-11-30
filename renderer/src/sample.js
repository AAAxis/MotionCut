// Default props for Remotion Studio (npm run studio) and smoke renders.
export const samplePlan = {
  seconds: 12,
  palette: 'violet',
  scenes: [
    { type: 'title', emoji: '📱', title: 'Get a number in seconds', subtitle: 'No SIM card needed', voiceover: '' },
    { type: 'steps', heading: 'How it works', items: ['Pick a country', 'Choose the service', 'Receive the code'], voiceover: '' },
    { type: 'stat', value: '180+', label: 'countries available', emoji: '🌍', voiceover: '' },
    { type: 'cta', title: 'Try it today', subtitle: 'Your first number is ready', emoji: '🚀', voiceover: '' },
  ],
};
