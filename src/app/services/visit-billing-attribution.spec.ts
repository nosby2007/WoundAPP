import { billingAttribution } from './visit.service';

describe('billingAttribution (check-in visit shell)', () => {
  it('copies all three fields when the Schedule names a billing provider', () => {
    expect(billingAttribution({ billingProviderUid: 'np1', billingProviderName: 'Jane NP', billingProviderNpi: '1234567890' }))
      .toEqual({ billingProviderUid: 'np1', billingProviderName: 'Jane NP', billingProviderNpi: '1234567890' });
  });

  it('adds no billing keys when the Schedule has none, so Firestore accepts the shell', () => {
    expect(billingAttribution({})).toEqual({});
    expect(billingAttribution({ billingProviderUid: null, billingProviderName: null, billingProviderNpi: null })).toEqual({});
    expect(billingAttribution({ billingProviderUid: '   ' })).toEqual({});
  });
});
