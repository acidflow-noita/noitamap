import { bindAttribute, bindText } from './i18n';

/** Open a channel's games or leaderboard without requiring a previous visit. */
export function channelResultsForm(channel: string, open: (login: string) => void) {
  const form = document.createElement('form');
  form.className = 'channel-results-form';
  const input = document.createElement('input');
  input.className = 'form-control';
  input.type = 'search';
  input.required = true;
  input.maxLength = 25;
  input.pattern = '[a-zA-Z0-9_]{1,25}';
  input.value = channel;
  bindAttribute(input, 'placeholder', 'Twitch channel');
  bindAttribute(input, 'aria-label', 'Twitch channel');
  const submit = bindText(document.createElement('button'), 'View results');
  submit.className = 'btn btn-outline theme-secondary';
  submit.type = 'submit';
  form.onsubmit = event => {
    event.preventDefault();
    open(input.value.toLowerCase());
  };
  form.append(input, submit);
  return { form, input, submit };
}
