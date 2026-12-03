import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import { renderWithProviders } from '../../../../../../e2e/ui/render';
import { SettingsModelPicker } from '../SettingsModelPicker';
import { datedModels } from './fixtures/models';

describe('SettingsModelPicker', () => {
  describe('when the field is on Auto', () => {
    it('names the model Auto runs on and marks it in the list, Auto first and then the newest models', async () => {
      const user = userEvent.setup();
      renderWithProviders(
        <SettingsModelPicker
          models={datedModels}
          value="auto"
          auto={{ effectiveModelId: 'openai/gpt-4.1' }}
          onValueChange={() => {}}
          aria-label="Observer model"
        />,
      );

      await user.click(screen.getByRole('button', { name: 'Observer model: Auto (GPT-4.1)' }));

      expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual([
        'Auto',
        'GPT-5',
        'GPT-4.1Default',
        'GPT-4o',
      ]);
    });
  });

  describe('when the field has a model picked', () => {
    it('marks no model as the default, even the one the server says runs', async () => {
      const user = userEvent.setup();
      renderWithProviders(
        <SettingsModelPicker
          models={datedModels}
          value="openai/gpt-4.1"
          auto={{ effectiveModelId: 'openai/gpt-4.1' }}
          onValueChange={() => {}}
          aria-label="Reflector model"
        />,
      );

      await user.click(screen.getByRole('button', { name: 'Reflector model: GPT-4.1' }));

      expect((await screen.findAllByRole('option')).map(option => option.textContent)).toEqual([
        'Auto',
        'GPT-5',
        'GPT-4.1',
        'GPT-4o',
      ]);
    });
  });
});
