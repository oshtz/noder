import { describe, expect, it } from 'vitest';
import { makeVariation, readVariation } from './variation';

describe('gallery variations', () => {
  it('keeps the resolved shot and generation settings without storing media or runtime state', () => {
    const { prompt, recipe } = makeVariation(
      {
        id: 'video-1',
        type: 'video',
        data: {
          prompt: 'unused __CHIP__',
          duration: 5,
          output: 'old result',
          title: 'private title',
          apiKey: 'secret',
          imageUrl: '/tmp/source.png',
        },
      },
      {
        mode: 'prediction',
        provider: 'replicate',
        model: 'google/veo',
        outputType: 'video',
        input: {
          prompt: 'Shot 3 at dawn',
          negative_prompt: 'fog',
          duration: 6,
          seed: 0,
          start_frame: 'https://files.example/frame.png?signature=secret',
          reference_images: ['data:image/png;base64,AAAA'],
          aspect_ratio: '16:9',
          draft: false,
          api_key: 'secret',
        },
      }
    );
    expect(prompt).toBe('Shot 3 at dawn');
    expect(recipe).not.toMatch(
      /secret|files\.example|base64|private title|old result|unused|source\.png/
    );
    expect(readVariation(recipe)).toEqual({
      type: 'video',
      needsMedia: true,
      data: {
        model: 'google/veo',
        provider: 'replicate',
        prompt,
        negativePrompt: 'fog',
        duration: 6,
        seed: 0,
        aspect_ratio: '16:9',
        draft: false,
      },
    });
  });

  it('restores an editable chat node with its original model ID and no embedded image', () => {
    const { recipe } = makeVariation(
      { id: 'text-1', type: 'text', data: { model: 'openai/gpt-4o' } },
      {
        mode: 'chat',
        outputType: 'text',
        provider: 'openai',
        model: 'gpt-4o',
        chat: {
          system: 'Use JSON',
          temperature: 0,
          maxTokens: 300,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Describe this' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
              ],
            },
          ],
        },
      }
    );
    expect(recipe).not.toContain('base64');
    expect(readVariation(recipe)).toEqual({
      type: 'text',
      needsMedia: true,
      data: {
        model: 'openai/gpt-4o',
        provider: 'openai',
        prompt: 'Describe this',
        systemPrompt: 'Use JSON',
        temperature: 0,
        maxTokens: 300,
      },
    });
  });

  it('uses the speech text and preserves the voice, without inventing a seed', () => {
    const { prompt, recipe } = makeVariation(
      { id: 'audio-1', type: 'audio', data: {} },
      {
        mode: 'prediction',
        provider: 'replicate',
        model: 'minimax/speech',
        outputType: 'audio',
        input: { text: 'Hello', voice_id: 'Kore', speed: 1.25 },
      }
    );
    expect(prompt).toBe('Hello');
    expect(readVariation(recipe)).toEqual({
      type: 'audio',
      needsMedia: false,
      data: {
        model: 'minimax/speech',
        provider: 'replicate',
        prompt,
        voice_id: 'Kore',
        speed: 1.25,
      },
    });
  });

  it('handles fal dimensions and output count', () => {
    const { recipe } = makeVariation(
      { id: 'image-1', type: 'image', data: {} },
      {
        mode: 'prediction',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        outputType: 'image',
        input: { prompt: 'Tower', image_size: { width: 768, height: 512 }, num_images: 2 },
      }
    );
    expect(readVariation(recipe)?.data).toMatchObject({ width: 768, height: 512, numOutputs: 2 });
  });

  it.each(['', 'null', '{}', '{"type":"media","data":{"mediaPath":"/tmp/private"}}'])(
    'ignores unreadable or unsupported recipes (%s)',
    (recipe) => {
      expect(readVariation(recipe)).toBeNull();
    }
  );
});
