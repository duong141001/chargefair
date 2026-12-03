import pytest

from chargefair import day_simulation as sim


def test_day_fixture_and_baseline_caps():
    start = sim.fixture()
    assert start == sim.fixture()
    assert len(start['vehicles']) == 24
    assert len(start['stations']) == 3
    assert len({s['location_name'] for s in start['stations']}) == 3
    assert all(len(s['profile']) == 288 and min(s['profile']) >= 0
               and max(s['profile']) <= s['rated_kw'] for s in start['stations'])
    state = start
    times = sorted({*range(0, sim.DAY + 1, sim.SLOT),
                    *(t for v in start['vehicles'] for t in (v['arrival'], v['departure']))})
    for clock in times:
        prior = state
        state = sim.advance(state, clock)
        cap = sim.caps(state)
        rates = sim.rates(state, cap, sim.BASE)
        for station, kw in cap.items():
            assert sum(rates.get(v['vehicle_id'], 0) for v in state['vehicles']
                       if v['station_id'] == station) <= kw + sim.EPS
        for before, v in zip(prior['vehicles'], state['vehicles']):
            assert before['station_id'] == v['station_id']
            assert 0 <= rates.get(v['vehicle_id'], 0) <= v['max_charge_kw']
            assert before['delivered_kwh'] <= v['delivered_kwh'] <= v['required_kwh']
            assert v['delivered_kwh'] + sim.remaining(v) == pytest.approx(v['required_kwh'])
            if not sim.present(v, clock):
                assert not rates.get(v['vehicle_id'], 0)
            if before['departure'] <= prior['cursor']:
                assert before['delivered_kwh'] == v['delivered_kwh']
    stats = sim.summary(state['vehicles'])
    assert stats['on_time_count'] + stats['missed_count'] == 24
    assert sum(s['delivered_kwh'] for s in stats['by_station'].values()) == pytest.approx(stats['delivered_kwh'])
    assert start['cursor'] == 0
    assert all(v['delivered_kwh'] == 0 for v in start['vehicles'])


def test_energy_segments_arrival_departure_completion_and_outage():
    state = sim.fixture()
    state['stations'][0]['profile'][:3] = [60, 0, 60]
    one, two = state['vehicles'][:2]
    state['vehicles'] = [one, two]
    one.update(arrival=295, departure=650, required_kwh=0.1)
    two.update(arrival=293, departure=607, required_kwh=3)
    out = sim.advance(state, 700)
    assert [v['delivered_kwh'] for v in out['vehicles']] == pytest.approx([0.1, 2 / 15])
    resumed = sim.advance(sim.advance(state, 301), 700)
    assert [v['delivered_kwh'] for v in resumed['vehicles']] == pytest.approx(
        [v['delivered_kwh'] for v in out['vehicles']])
    assert sim.caps(sim.advance(state, 301))['north'] == 0
