import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import {
  installConsoleErrorFilter,
  makeServicesManager,
  withSystem,
} from '../../test-utils/harness';

import FeedbackPanel from './FeedbackPanel';

// Mutable hook returns so each test drives identity / viewport branches.
let mockImageViewerReturn: any = { StudyInstanceUIDs: ['study-1'] };
let mockAuthReturn: any = [{ user: null }];
let mockViewportGridReturn: any = [
  { activeViewportId: null, viewports: new Map() },
  { setActiveViewportId: jest.fn() },
];

jest.mock('@ohif/ui-next', () => {
  const actual = jest.requireActual('@ohif/ui-next');
  return {
    ...actual,
    useImageViewer: () => mockImageViewerReturn,
    useUserAuthentication: () => mockAuthReturn,
    useViewportGrid: () => mockViewportGridReturn,
  };
});

// AI result metadata + current result fixtures.
const META = [
  { displaySetInstanceUID: 'sr-1', modelName: 'BreastNet', isSelected: true },
  { displaySetInstanceUID: 'sr-2', modelName: 'BreastNet v2', isSelected: false },
];
const CURRENT = {
  modelInfo: { name: 'BreastNet', algorithmVersion: '1.2.0' },
  resultTs: '2024-03-15T10:00:00Z',
  classifications: [
    { side: 'Left', result: 'Benign', confidence: 88.5 },
    { side: 'Right', result: 'Malignant', confidence: 91.2 },
  ],
};

function makeAiResultsService(over: any = {}) {
  return {
    EVENTS: { AI_RESULT_SELECTED: 'sel' },
    subscribe: jest.fn(() => ({ unsubscribe: jest.fn() })),
    getAIResultMetadata: jest.fn(() => META),
    getSelectedAIResult: jest.fn(() => CURRENT),
    setSelectedAIResult: jest.fn(),
    getAIResultByDisplaySet: jest.fn(() => CURRENT),
    ...over,
  };
}

function services(over: any = {}) {
  return makeServicesManager({
    services: {
      aiResultsService: makeAiResultsService(over.aiResultsService),
      userAuthenticationService: {
        getUser: jest.fn(() => null),
        setUser: jest.fn(),
        ...over.userAuthenticationService,
      },
      uiNotificationService: { show: jest.fn() },
      uiModalService: { show: jest.fn() },
      displaySetService: { getDisplaySetByUID: jest.fn(() => null) },
      ...over.services,
    },
  });
}

installConsoleErrorFilter({ silenceLog: true });

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  mockImageViewerReturn = { StudyInstanceUIDs: ['study-1'] };
  mockAuthReturn = [{ user: null }];
  mockViewportGridReturn = [
    { activeViewportId: null, viewports: new Map() },
    { setActiveViewportId: jest.fn() },
  ];
  (global as any).fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ users: [] }),
    text: async () => '',
  });
});

async function renderPanel(svc = services()) {
  withSystem(svc);
  let utils: any;
  await act(async () => {
    utils = render(<FeedbackPanel />);
  });
  // Flush the async per-result feedback-marker effect (Promise.all of fetches)
  // so its trailing setState lands inside act and the tree is settled.
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return { ...utils, svc };
}

// --- Helpers for the tests that feedback goes to the AI result on screen ---

// A fake aiResultsService that behaves like the real one: each study has its
// own selected result, and selecting another one announces it to subscribers.
// `studies` maps a study UID to its results by display set UID; the first
// result of each study starts selected.
function switchingServices(studies: Record<string, Record<string, any>>) {
  const selected: Record<string, string> = {};
  for (const [study, results] of Object.entries(studies)) {
    selected[study] = Object.keys(results)[0];
  }
  const listeners = new Set<() => void>();
  return services({
    aiResultsService: {
      subscribe: jest.fn((_event, callback) => {
        listeners.add(callback);
        return { unsubscribe: jest.fn(() => listeners.delete(callback)) };
      }),
      getAIResultMetadata: jest.fn(study =>
        Object.entries(studies[study] ?? {}).map(([uid, result]) => ({
          displaySetInstanceUID: uid,
          modelName: result.modelInfo.name,
          isSelected: uid === selected[study],
        }))
      ),
      getSelectedAIResult: jest.fn(study => studies[study]?.[selected[study]] ?? null),
      getAIResultByDisplaySet: jest.fn((study, uid) => studies[study]?.[uid] ?? null),
      setSelectedAIResult: jest.fn((study, uid) => {
        if (selected[study] !== uid) {
          selected[study] = uid;
          listeners.forEach(listener => listener());
        }
      }),
    },
  });
}

// A result that differs from CURRENT by `change`, and whose predictions differ
// visibly from CURRENT's on both sides.
function otherResult(change: object) {
  return {
    ...CURRENT,
    classifications: [
      { side: 'Left', result: 'Malignant', confidence: 77.0 },
      { side: 'Right', result: 'Benign', confidence: 64.0 },
    ],
    ...change,
  };
}

// How the feedback service identifies a result.
const keyOf = (study: string, result: any) =>
  [study, result.modelInfo.name, result.modelInfo.algorithmVersion, result.resultTs].join('|');

const respond = (body: unknown, status = 200) => ({
  ok: status < 300,
  status,
  json: async () => body,
  text: async () => '',
});

// A fake feedback service. GET /feedback returns the feedback `stored` for the
// result asked about (by keyOf); POST /feedback/submit answers 201. Requests for
// which `hold` is true (given keyOf the result, or 'submit') wait until the test
// calls release().
function feedbackServer({
  stored = {},
  hold = () => false,
}: { stored?: Record<string, object[]>; hold?: (request: string) => boolean } = {}) {
  const waiting: Array<() => void> = [];
  const fetchMock = jest.fn((url: string) => {
    let request = 'submit';
    let response = respond({}, 201);
    if (!String(url).includes('/feedback/submit')) {
      const q = new URLSearchParams(String(url).split('?')[1]);
      request = ['study_uid', 'model_name', 'model_version', 'result_ts']
        .map(name => q.get(name))
        .join('|');
      response = respond({ users: stored[request] ?? [] });
    }
    if (hold(request)) {
      return new Promise(resolve => waiting.push(() => resolve(response)));
    }
    return Promise.resolve(response);
  });
  (global as any).fetch = fetchMock;
  const release = () =>
    act(async () => {
      waiting.splice(0).forEach(answer => answer());
      await new Promise(resolve => setTimeout(resolve, 0));
    });
  return { fetchMock, release };
}

// The bodies of all feedback submitted.
function submitted(fetchMock: jest.Mock) {
  return fetchMock.mock.calls
    .filter(c => String(c[0]).includes('/feedback/submit'))
    .map(c => JSON.parse(c[1].body));
}

// What the panel shows of the result on screen: its identity and predictions.
function onScreen() {
  const value = (label: string) =>
    screen.getByText(label).parentElement!.textContent!.replace(label, '').trim();
  const prediction = (side: string) =>
    screen
      .getByText(`${side} Breast`)
      .parentElement!.textContent!.match(/AI Prediction: ([^%]*%)/)![1];
  return {
    model_name: value('Model:'),
    model_version: value('Version:'),
    result_ts: value('Result time:'),
    left: prediction('Left'),
    right: prediction('Right'),
  };
}

const shownAs = (result: any) => ({
  model_name: result.modelInfo.name,
  model_version: result.modelInfo.algorithmVersion,
  result_ts: result.resultTs,
  left:
    result.classifications[0].result + ' ' + result.classifications[0].confidence.toFixed(1) + '%',
  right:
    result.classifications[1].result + ' ' + result.classifications[1].confidence.toFixed(1) + '%',
});

// The verdicts chosen in the form, e.g. ['Agree', 'Disagree'].
const chosenVerdicts = () =>
  (screen.getAllByRole('radio') as HTMLInputElement[]).filter(r => r.checked).map(r => r.value);

async function selectResult(uid: string) {
  await act(async () => {
    fireEvent.change(screen.getByRole('combobox'), { target: { value: uid } });
  });
}

async function submitVerdicts(left: string, right: string) {
  fireEvent.click(screen.getAllByDisplayValue(left)[0]);
  fireEvent.click(screen.getAllByDisplayValue(right)[1]);
  await act(async () => {
    fireEvent.click(screen.getByText('Submit Feedback'));
  });
}

// Shows CURRENT, switches to `second`, submits, and expects the feedback to carry
// the identity of `second`, which the panel shows with its own predictions.
async function expectFeedbackForTheResultOnScreen(second: any) {
  mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
  const { fetchMock } = feedbackServer();
  await renderPanel(switchingServices({ 'study-1': { 'sr-1': CURRENT, 'sr-2': second } }));
  expect(onScreen()).toEqual(shownAs(CURRENT));

  await selectResult('sr-2');
  expect(onScreen()).toEqual(shownAs(second));
  await submitVerdicts('Agree', 'Disagree');

  expect(submitted(fetchMock)).toEqual([
    {
      study_uid: 'study-1',
      model_name: second.modelInfo.name,
      model_version: second.modelInfo.algorithmVersion,
      result_ts: second.resultTs,
      user_id: 'rad-7',
      verdict_L: 1,
      verdict_R: -1,
    },
  ]);
}

describe('FeedbackPanel', () => {
  it('shows the name prompt when no user identity is resolvable', async () => {
    await renderPanel();
    expect(screen.getByText('Please enter your name to provide feedback.')).toBeTruthy();
    const save = screen.getByText('Save') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });

  it('enables Save once a name is typed, persists it, and reflects identity into the auth service', async () => {
    const svc = services();
    await renderPanel(svc);
    const input = screen.getByPlaceholderText('Your name');
    fireEvent.change(input, { target: { value: ' Dr Who ' } });
    const save = screen.getByText('Save') as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(save);
    });
    expect(window.localStorage.getItem('ohif.aiFeedback.displayName')).toBe('Dr Who');
    expect(svc.services.userAuthenticationService.setUser).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'Dr Who', name: 'Dr Who', source: 'local' })
    );
  });

  it('renders the full form once a user identity exists (from auth profile)', async () => {
    mockAuthReturn = [{ user: { profile: { preferred_username: 'radiologist1' } } }];
    await renderPanel();
    expect(screen.getByText(/Signed in as/)).toBeTruthy();
    expect(screen.getByText('radiologist1')).toBeTruthy();
    // Submit present and disabled until both sides chosen.
    const submit = screen.getByText('Submit Feedback') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
  });

  it('shows the AI model info and per-side AI predictions when a result is selected', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'u1' } } }];
    await renderPanel();
    expect(screen.getByText(/AI Prediction: Benign/)).toBeTruthy();
    expect(screen.getByText(/AI Prediction: Malignant/)).toBeTruthy();
    expect(screen.getByText('Left Breast')).toBeTruthy();
    expect(screen.getByText('Right Breast')).toBeTruthy();
  });

  it('shows "No AI result selected." when the service has no current result', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'u1' } } }];
    const svc = services();
    svc.services.aiResultsService.getSelectedAIResult = jest.fn(() => null);
    svc.services.aiResultsService.getAIResultMetadata = jest.fn(() => []);
    await renderPanel(svc);
    expect(screen.getByText('No AI result selected.')).toBeTruthy();
  });

  // The submit payload takes study_uid from the *current* study but the model /
  // version / timestamp from whatever result is on screen. If a study without
  // AI results kept the previous study's result, the panel would file feedback
  // against a (study, result) pair that never existed.
  it('drops the previous study’s result when the new study has none', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'u1' } } }];
    const svc = services();
    const { rerender } = await renderPanel(svc);
    expect(screen.getByText(/AI Prediction: Benign/)).toBeTruthy();

    // Same mounted panel, viewport now on a study with no AI output.
    svc.services.aiResultsService.getSelectedAIResult = jest.fn(() => null);
    svc.services.aiResultsService.getAIResultMetadata = jest.fn(() => []);
    mockImageViewerReturn = { StudyInstanceUIDs: ['study-2'] };
    await act(async () => {
      rerender(<FeedbackPanel />);
    });

    expect(screen.queryByText(/AI Prediction: Benign/)).toBeNull();
    expect(screen.getByText('No AI result selected.')).toBeTruthy();
    expect((screen.getByText('Submit Feedback') as HTMLButtonElement).disabled).toBe(true);
  });

  it('keeps submit disabled until both Left and Right verdicts are chosen (validation branch)', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'u1' } } }];
    await renderPanel();
    const submit = () => screen.getByText('Submit Feedback') as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    // Choose Left only -> still disabled (Right verdict missing).
    fireEvent.click(screen.getAllByDisplayValue('Agree')[0]);
    expect(submit().disabled).toBe(true);
    // Choosing Right too enables it.
    fireEvent.click(screen.getAllByDisplayValue('Agree')[1]);
    expect(submit().disabled).toBe(false);
  });

  it('submits a valid payload on 201 and shows a success notification [VER-042.4]', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const svc = services();
    const fetchMock = jest
      .fn()
      // checkSubmissionStatus + per-result markers polling
      .mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ users: [] }),
        text: async () => '',
      });
    (global as any).fetch = fetchMock;
    await renderPanel(svc);

    // Choose a verdict on both sides.
    const lefts = screen.getAllByDisplayValue('Agree');
    fireEvent.click(lefts[0]); // Left Agree
    const disagrees = screen.getAllByDisplayValue('Disagree');
    fireEvent.click(disagrees[1]); // Right Disagree

    // Next submit POST returns 201; the follow-up status refetch reports the
    // user as already submitted so the panel stays locked.
    fetchMock.mockResolvedValueOnce({
      status: 201,
      ok: true,
      json: async () => ({}),
      text: async () => '',
    });
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ users: [{ user_id: 'rad-7', verdict_L: 1, verdict_R: -1 }] }),
      text: async () => '',
    });

    const submit = screen.getByText('Submit Feedback') as HTMLButtonElement;
    expect(submit.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(submit);
    });

    const postCall = fetchMock.mock.calls.find(c => String(c[0]).includes('/feedback/submit'));
    expect(postCall).toBeTruthy();
    const body = JSON.parse(postCall![1].body);
    expect(body).toMatchObject({
      study_uid: 'study-1',
      model_name: 'BreastNet',
      model_version: '1.2.0',
      result_ts: '2024-03-15T10:00:00Z',
      user_id: 'rad-7',
      verdict_L: 1, // Agree
      verdict_R: -1, // Disagree
    });
    await waitFor(() =>
      expect(svc.services.uiNotificationService.show).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'success' })
      )
    );
    // After a successful submit the panel locks and offers an Edit button.
    expect(screen.getByText('Edit Feedback')).toBeTruthy();
  });

  it('surfaces a 409 conflict as an "Already submitted" message', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const svc = services();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ users: [] }),
      text: async () => '',
    });
    (global as any).fetch = fetchMock;
    await renderPanel(svc);
    fireEvent.click(screen.getAllByDisplayValue('Agree')[0]);
    fireEvent.click(screen.getAllByDisplayValue('Agree')[1]);
    fetchMock.mockResolvedValueOnce({
      status: 409,
      ok: false,
      json: async () => ({}),
      text: async () => '',
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Submit Feedback'));
    });
    await waitFor(() =>
      expect(screen.getByText('Already submitted for this result.')).toBeTruthy()
    );
  });

  it('shows an error message when the submit POST fails with a server error body', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const svc = services();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ users: [] }),
      text: async () => '',
    });
    (global as any).fetch = fetchMock;
    await renderPanel(svc);
    fireEvent.click(screen.getAllByDisplayValue('Agree')[0]);
    fireEvent.click(screen.getAllByDisplayValue('Agree')[1]);
    fetchMock.mockResolvedValueOnce({
      status: 500,
      ok: false,
      json: async () => ({}),
      text: async () => 'boom',
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Submit Feedback'));
    });
    await waitFor(() => expect(screen.getByText('boom')).toBeTruthy());
  });

  it('changing the AI result dropdown calls setSelectedAIResult with the new UID', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'u1' } } }];
    const svc = services();
    await renderPanel(svc);
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, { target: { value: 'sr-2' } });
    });
    expect(svc.services.aiResultsService.setSelectedAIResult).toHaveBeenCalledWith(
      'study-1',
      'sr-2',
      expect.anything()
    );
  });

  it('Next navigates AI results via setSelectedAIResult', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'u1' } } }];
    const svc = services();
    await renderPanel(svc);
    await act(async () => {
      fireEvent.click(screen.getByTitle('Next AI Result'));
    });
    expect(svc.services.aiResultsService.setSelectedAIResult).toHaveBeenCalledWith(
      'study-1',
      'sr-2',
      expect.anything()
    );
  });

  it('prefills and locks the form when the backend reports the user already submitted', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const svc = services();
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ users: [{ user_id: 'rad-7', verdict_L: 1, verdict_R: -1 }] }),
      text: async () => '',
    });
    await renderPanel(svc);
    await waitFor(() => expect(screen.getByText('Submitted')).toBeTruthy());
    expect(screen.getByText('Edit Feedback')).toBeTruthy();
  });

  // --- VER-042.4: feedback goes to the AI result on screen (HAZ-043) ---
  //
  // These tests use a fake aiResultsService that behaves like the real one:
  // selecting a result announces it, and the panel then reads the new result.
  // Each switch changes one identity value only, and the new result's
  // predictions differ visibly, so a panel that showed one result but sent or
  // kept feedback for another would fail.

  it('sends feedback for the result on screen after switching to another model [VER-042.4]', async () => {
    await expectFeedbackForTheResultOnScreen(
      otherResult({ modelInfo: { name: 'DenseNet', algorithmVersion: '1.2.0' } })
    );
  });

  it('sends feedback for the result on screen after switching to another model version [VER-042.4]', async () => {
    await expectFeedbackForTheResultOnScreen(
      otherResult({ modelInfo: { name: 'BreastNet', algorithmVersion: '1.3.0' } })
    );
  });

  it('sends feedback for the result on screen after switching to another processing run [VER-042.4]', async () => {
    await expectFeedbackForTheResultOnScreen(otherResult({ resultTs: '2024-03-16T08:30:00Z' }));
  });

  it('sends feedback for the result on screen after switching to another study [VER-042.4]', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    // The same model, version and result time, in another study.
    const sameRunElsewhere = otherResult({});
    const { fetchMock } = feedbackServer();
    const { rerender } = await renderPanel(
      switchingServices({ 'study-1': { 'sr-1': CURRENT }, 'study-2': { 'sr-3': sameRunElsewhere } })
    );
    fireEvent.click(screen.getAllByDisplayValue('Agree')[0]);
    fireEvent.click(screen.getAllByDisplayValue('Agree')[1]);

    mockImageViewerReturn = { StudyInstanceUIDs: ['study-2'] };
    await act(async () => {
      rerender(<FeedbackPanel />);
    });
    expect(onScreen()).toEqual(shownAs(sameRunElsewhere));
    expect(chosenVerdicts()).toEqual([]);
    await submitVerdicts('Disagree', 'Unsure');

    expect(submitted(fetchMock)).toEqual([
      {
        study_uid: 'study-2',
        model_name: 'BreastNet',
        model_version: '1.2.0',
        result_ts: '2024-03-15T10:00:00Z',
        user_id: 'rad-7',
        verdict_L: -1,
        verdict_R: 0,
      },
    ]);
  });

  it('clears the chosen verdicts when another result is selected [VER-042.4]', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const second = otherResult({ resultTs: '2024-03-16T08:30:00Z' });
    feedbackServer();
    await renderPanel(switchingServices({ 'study-1': { 'sr-1': CURRENT, 'sr-2': second } }));
    fireEvent.click(screen.getAllByDisplayValue('Agree')[0]);
    fireEvent.click(screen.getAllByDisplayValue('Agree')[1]);
    expect((screen.getByText('Submit Feedback') as HTMLButtonElement).disabled).toBe(false);

    await selectResult('sr-2');

    expect(onScreen()).toEqual(shownAs(second));
    expect(chosenVerdicts()).toEqual([]);
    expect((screen.getByText('Submit Feedback') as HTMLButtonElement).disabled).toBe(true);
  });

  it('does not carry submitted feedback over to another result [VER-042.4]', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const second = otherResult({ resultTs: '2024-03-16T08:30:00Z' });
    feedbackServer({
      stored: { [keyOf('study-1', CURRENT)]: [{ user_id: 'rad-7', verdict_L: 1, verdict_R: -1 }] },
    });
    await renderPanel(switchingServices({ 'study-1': { 'sr-1': CURRENT, 'sr-2': second } }));
    await waitFor(() => expect(screen.getByText('Edit Feedback')).toBeTruthy());
    expect(chosenVerdicts()).toEqual(['Agree', 'Disagree']);

    await selectResult('sr-2');

    expect(onScreen()).toEqual(shownAs(second));
    expect(screen.queryByText('Edit Feedback')).toBeNull();
    expect(chosenVerdicts()).toEqual([]);
  });

  it('ignores feedback for the previous result that arrives after switching [VER-042.4]', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const second = otherResult({ resultTs: '2024-03-16T08:30:00Z' });
    const server = feedbackServer({
      stored: { [keyOf('study-1', CURRENT)]: [{ user_id: 'rad-7', verdict_L: 1, verdict_R: -1 }] },
      hold: request => request === keyOf('study-1', CURRENT),
    });
    await renderPanel(switchingServices({ 'study-1': { 'sr-1': CURRENT, 'sr-2': second } }));

    await selectResult('sr-2');
    await server.release(); // the reader's feedback on the first result arrives late

    expect(onScreen()).toEqual(shownAs(second));
    expect(screen.queryByText('Edit Feedback')).toBeNull();
    expect(chosenVerdicts()).toEqual([]);
  });

  it('does not mark the next result as submitted when a submit finishes after switching [VER-042.4]', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const second = otherResult({ resultTs: '2024-03-16T08:30:00Z' });
    const server = feedbackServer({ hold: request => request === 'submit' });
    await renderPanel(switchingServices({ 'study-1': { 'sr-1': CURRENT, 'sr-2': second } }));
    await submitVerdicts('Agree', 'Disagree');

    await selectResult('sr-2');
    await server.release(); // the server confirms the first result's feedback late

    // The feedback went to the result on screen when it was submitted ...
    expect(submitted(server.fetchMock)).toEqual([
      expect.objectContaining({
        model_name: 'BreastNet',
        model_version: '1.2.0',
        result_ts: '2024-03-15T10:00:00Z',
      }),
    ]);
    // ... and the result on screen now is still open for its own feedback.
    expect(onScreen()).toEqual(shownAs(second));
    expect(screen.queryByText('Edit Feedback')).toBeNull();
    expect(chosenVerdicts()).toEqual([]);
  });

  it('clears a stale submit message when the AI result changes', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const svc = services();
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ users: [] }),
      text: async () => '',
    });
    (global as any).fetch = fetchMock;
    await renderPanel(svc);

    fireEvent.click(screen.getAllByDisplayValue('Agree')[0]);
    fireEvent.click(screen.getAllByDisplayValue('Agree')[1]);
    fetchMock.mockResolvedValueOnce({
      status: 500,
      ok: false,
      json: async () => ({}),
      text: async () => 'boom',
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Submit Feedback'));
    });
    await waitFor(() => expect(screen.getByText('boom')).toBeTruthy());

    // Switching results must not leave the previous result's error message behind.
    const select = screen.getByRole('combobox') as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, { target: { value: 'sr-2' } });
    });
    expect(screen.queryByText('boom')).toBeNull();
  });

  it('passes an AbortSignal to the feedback-status request', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'rad-7' } } }];
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ users: [] }),
      text: async () => '',
    });
    (global as any).fetch = fetchMock;
    await renderPanel();

    // The status request is now abortable so a stale response for a previously
    // selected result can be cancelled instead of landing on the current one.
    const statusCallHasSignal = fetchMock.mock.calls.some(
      c => String(c[0]).includes('/feedback?') && c[1] && c[1].signal
    );
    expect(statusCallHasSignal).toBe(true);
  });

  it('unsubscribes from AI selection events on unmount', async () => {
    mockAuthReturn = [{ user: { profile: { sub: 'u1' } } }];
    const unsubscribe = jest.fn();
    const svc = services();
    svc.services.aiResultsService.subscribe = jest.fn(() => ({ unsubscribe }));
    const { unmount } = await renderPanel(svc);
    expect(svc.services.aiResultsService.subscribe).toHaveBeenCalledWith(
      'sel',
      expect.any(Function)
    );
    unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });
});
