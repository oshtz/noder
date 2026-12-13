import { describe, expect, it } from 'vitest';
import {
  PROVIDER_LABELS,
  SUPPORTED_PROVIDERS,
  isProviderId,
  isProviderSupported,
  resolveProvider,
  toProviderModel,
} from './resolve';

describe('isProviderId', () => {
  it('accepts every known provider', () => {
    for (const id of Object.keys(PROVIDER_LABELS)) {
      expect(isProviderId(id)).toBe(true);
    }
  });

  it('rejects unknown strings and non-strings', () => {
    expect(isProviderId('gemini')).toBe(false);
    expect(isProviderId('')).toBe(false);
    expect(isProviderId('Replicate')).toBe(false);
    expect(isProviderId(undefined)).toBe(false);
    expect(isProviderId(null)).toBe(false);
    expect(isProviderId(1)).toBe(false);
    expect(isProviderId({ provider: 'fal' })).toBe(false);
    expect(isProviderId('constructor')).toBe(false);
    expect(isProviderId('toString')).toBe(false);
  });
});

describe('isProviderSupported', () => {
  it('follows the supported-provider table', () => {
    expect(isProviderSupported('openrouter', 'text')).toBe(true);
    expect(isProviderSupported('ollama', 'text')).toBe(true);
    expect(isProviderSupported('fal', 'text')).toBe(false);

    expect(isProviderSupported('openrouter', 'image')).toBe(true);
    expect(isProviderSupported('fal', 'image')).toBe(true);
    expect(isProviderSupported('openai', 'image')).toBe(false);

    for (const kind of ['video', 'audio', 'upscaler'] as const) {
      expect(SUPPORTED_PROVIDERS[kind]).toEqual(['replicate', 'fal']);
      expect(isProviderSupported('openrouter', kind)).toBe(false);
    }
  });
});

describe('resolveProvider', () => {
  describe('model ids that name their provider', () => {
    it('sends ollama/ and lmstudio/ text models to the local runtime', () => {
      expect(resolveProvider({ model: 'ollama/llama3.2', kind: 'text' })).toBe('ollama');
      expect(resolveProvider({ model: 'lmstudio/qwen2.5-7b', kind: 'text' })).toBe('lmstudio');
      expect(resolveProvider({ model: 'Ollama/llama3.2', kind: 'text' })).toBe('ollama');
    });

    it('lets the model id win over an explicit provider', () => {
      expect(
        resolveProvider({ model: 'ollama/llama3.2', kind: 'text', explicit: 'openrouter' })
      ).toBe('ollama');
      expect(
        resolveProvider({ model: 'fal-ai/flux/dev', kind: 'image', explicit: 'replicate' })
      ).toBe('fal');
    });

    it('only treats ollama/lmstudio ids as local for text nodes', () => {
      expect(resolveProvider({ model: 'ollama/llama3.2', kind: 'image' })).toBe('replicate');
      expect(resolveProvider({ model: 'lmstudio/model', kind: 'video' })).toBe('replicate');
    });

    it('sends fal-ai/ models to fal for every media kind', () => {
      for (const kind of ['image', 'video', 'audio', 'upscaler'] as const) {
        expect(resolveProvider({ model: 'fal-ai/some-model', kind })).toBe('fal');
      }
    });

    it('does not send fal-ai/ models to fal for text nodes', () => {
      expect(resolveProvider({ model: 'fal-ai/any-llm', kind: 'text' })).toBe('replicate');
    });
  });

  describe('explicit provider', () => {
    it('uses the explicit provider when it supports the node kind', () => {
      expect(
        resolveProvider({ model: 'openai/gpt-4o-mini', kind: 'text', explicit: 'openai' })
      ).toBe('openai');
      expect(
        resolveProvider({ model: 'openai/gpt-4o-mini', kind: 'text', explicit: 'replicate' })
      ).toBe('replicate');
      expect(
        resolveProvider({
          model: 'google/gemini-2.5-flash-image',
          kind: 'image',
          explicit: 'openrouter',
        })
      ).toBe('openrouter');
      expect(resolveProvider({ model: 'some/model', kind: 'video', explicit: 'fal' })).toBe('fal');
      expect(resolveProvider({ model: 'llama3.2', kind: 'text', explicit: 'ollama' })).toBe(
        'ollama'
      );
    });

    it('wins over availability-based inference', () => {
      expect(
        resolveProvider({
          model: 'anthropic/claude-sonnet-4.5',
          kind: 'text',
          explicit: 'anthropic',
          available: { openrouter: true, anthropic: true },
        })
      ).toBe('anthropic');
    });

    it('ignores an explicit provider that cannot run the node kind', () => {
      expect(
        resolveProvider({
          model: 'black-forest-labs/flux-schnell',
          kind: 'image',
          explicit: 'openai',
        })
      ).toBe('replicate');
      expect(resolveProvider({ model: 'owner/model', kind: 'video', explicit: 'openrouter' })).toBe(
        'replicate'
      );
      expect(
        resolveProvider({
          model: 'openai/gpt-4o-mini',
          kind: 'text',
          explicit: 'fal',
          available: { openrouter: true },
        })
      ).toBe('openrouter');
    });

    it('ignores values that are not provider ids', () => {
      expect(resolveProvider({ model: 'owner/model', kind: 'image', explicit: 'midjourney' })).toBe(
        'replicate'
      );
      expect(resolveProvider({ model: 'owner/model', kind: 'image', explicit: 42 })).toBe(
        'replicate'
      );
      expect(resolveProvider({ model: 'owner/model', kind: 'image', explicit: '' })).toBe(
        'replicate'
      );
    });
  });

  describe('inferred from the model owner (text nodes)', () => {
    it('prefers OpenRouter when it is available', () => {
      expect(
        resolveProvider({
          model: 'openai/gpt-4o-mini',
          kind: 'text',
          available: { openrouter: true, openai: true, replicate: true },
        })
      ).toBe('openrouter');
      expect(
        resolveProvider({
          model: 'meta-llama/llama-3.3-70b-instruct',
          kind: 'text',
          available: { openrouter: true },
        })
      ).toBe('openrouter');
    });

    it('falls back to the owner’s direct API', () => {
      expect(
        resolveProvider({ model: 'openai/gpt-4o-mini', kind: 'text', available: { openai: true } })
      ).toBe('openai');
      expect(
        resolveProvider({
          model: 'anthropic/claude-sonnet-4.5',
          kind: 'text',
          available: { anthropic: true, replicate: true },
        })
      ).toBe('anthropic');
      expect(
        resolveProvider({
          model: 'google/gemini-2.5-flash',
          kind: 'text',
          available: { google: true },
        })
      ).toBe('google');
    });

    it('does not use another vendor’s direct API', () => {
      expect(
        resolveProvider({
          model: 'anthropic/claude-sonnet-4.5',
          kind: 'text',
          available: { openai: true, replicate: true },
        })
      ).toBe('replicate');
    });

    it('falls back to Replicate when only Replicate is available', () => {
      expect(
        resolveProvider({
          model: 'openai/gpt-4o-mini',
          kind: 'text',
          available: { replicate: true },
        })
      ).toBe('replicate');
      expect(
        resolveProvider({
          model: 'deepseek/deepseek-r1',
          kind: 'text',
          available: { replicate: true, openai: true },
        })
      ).toBe('replicate');
    });

    it('defaults to OpenRouter when nothing is configured', () => {
      expect(resolveProvider({ model: 'openai/gpt-4o-mini', kind: 'text' })).toBe('openrouter');
      expect(resolveProvider({ model: 'x-ai/grok-4', kind: 'text', available: {} })).toBe(
        'openrouter'
      );
    });

    it('matches the owner case-insensitively', () => {
      expect(
        resolveProvider({ model: 'OpenAI/gpt-4o-mini', kind: 'text', available: { openai: true } })
      ).toBe('openai');
    });

    it('sends unknown owners to Replicate', () => {
      expect(
        resolveProvider({
          model: 'meta/meta-llama-3-70b-instruct',
          kind: 'text',
          available: { openrouter: true },
        })
      ).toBe('replicate');
      expect(resolveProvider({ model: 'no-owner-model', kind: 'text' })).toBe('replicate');
      expect(resolveProvider({ model: '', kind: 'text' })).toBe('replicate');
    });
  });

  describe('media nodes', () => {
    it('defaults to Replicate, even for chat-vendor owners', () => {
      expect(
        resolveProvider({
          model: 'google/nano-banana',
          kind: 'image',
          available: { openrouter: true, google: true },
        })
      ).toBe('replicate');
      expect(resolveProvider({ model: 'google/veo-3', kind: 'video' })).toBe('replicate');
      expect(resolveProvider({ model: 'google/lyria-2', kind: 'audio' })).toBe('replicate');
      expect(resolveProvider({ model: 'recraft-ai/recraft-crisp-upscale', kind: 'upscaler' })).toBe(
        'replicate'
      );
    });
  });
});

describe('toProviderModel', () => {
  it('strips the runtime prefix for local providers', () => {
    expect(toProviderModel('ollama', 'ollama/llama3.2')).toBe('llama3.2');
    expect(toProviderModel('lmstudio', 'lmstudio/qwen2.5-7b-instruct')).toBe('qwen2.5-7b-instruct');
    expect(toProviderModel('ollama', 'llama3.2:latest')).toBe('llama3.2:latest');
  });

  it('strips only the leading owner segment', () => {
    expect(toProviderModel('ollama', 'ollama/library/llama3.2')).toBe('library/llama3.2');
    expect(toProviderModel('lmstudio', 'lmstudio/lmstudio-community/gemma')).toBe(
      'lmstudio-community/gemma'
    );
  });

  it('strips the owner for OpenAI and Google', () => {
    expect(toProviderModel('openai', 'openai/gpt-4o-mini')).toBe('gpt-4o-mini');
    expect(toProviderModel('google', 'google/gemini-2.5-flash')).toBe('gemini-2.5-flash');
    expect(toProviderModel('openai', 'OpenAI/gpt-4o-mini')).toBe('gpt-4o-mini');
  });

  it('strips the owner and converts dots to dashes for Anthropic', () => {
    expect(toProviderModel('anthropic', 'anthropic/claude-sonnet-4.5')).toBe('claude-sonnet-4-5');
    expect(toProviderModel('anthropic', 'claude-3.5-haiku')).toBe('claude-3-5-haiku');
  });

  it('keeps dots for providers other than Anthropic', () => {
    expect(toProviderModel('openai', 'openai/gpt-4.1')).toBe('gpt-4.1');
    expect(toProviderModel('google', 'google/gemini-2.5-pro')).toBe('gemini-2.5-pro');
  });

  it('leaves a different owner in place', () => {
    expect(toProviderModel('openai', 'meta-llama/llama-3.3-70b')).toBe('meta-llama/llama-3.3-70b');
  });

  it('keeps the full id for OpenRouter, Replicate and fal', () => {
    expect(toProviderModel('openrouter', 'openai/gpt-4o-mini')).toBe('openai/gpt-4o-mini');
    expect(toProviderModel('replicate', 'black-forest-labs/flux-schnell')).toBe(
      'black-forest-labs/flux-schnell'
    );
    expect(toProviderModel('fal', 'fal-ai/flux/dev')).toBe('fal-ai/flux/dev');
  });

  it('trims whitespace', () => {
    expect(toProviderModel('replicate', '  owner/model  ')).toBe('owner/model');
    expect(toProviderModel('openai', ' openai/gpt-4o ')).toBe('gpt-4o');
  });
});

describe('PROVIDER_LABELS', () => {
  it('has a display name for every provider', () => {
    expect(PROVIDER_LABELS).toEqual({
      replicate: 'Replicate',
      fal: 'fal.ai',
      openrouter: 'OpenRouter',
      openai: 'OpenAI',
      anthropic: 'Anthropic',
      google: 'Google Gemini',
      ollama: 'Ollama',
      lmstudio: 'LM Studio',
      comfyui: 'ComfyUI',
    });
  });
});
