# Word captions

`capcutctl captions` writes one caption for each spoken word, as normal CapCut text clips. You can
edit, move or delete each word in CapCut. It does not use CapCut's paid captions, and it does not
burn text into the picture.

```sh
capcutctl captions --project "My Edit"                       # from the sound of the edit
capcutctl captions --project "My Edit" --script script.txt   # your script corrects the spelling
capcutctl captions --project "My Edit" --cues cues.json      # your own words and times
capcutctl captions --project "My Edit" --replace             # write them again
capcutctl captions --project "My Edit" --reposition          # new places after a layout change
capcutctl captions --project "My Edit" --restyle             # every word in the one style
```

Close CapCut, and run it when the cut is final. `--dry-run` shows the plan and writes nothing.

## From the sound

- It mixes only the voice track of the edit, with its cuts, order, speed and volume. Music and
  sounds stay out. `--track` names another track. Reversed or curve-speed voice is refused.
- It needs a speech model on this computer, so the sound stays here. The first run downloads the
  model. `capcutctl preflight` says if something is missing.

  ```sh
  .venv/bin/python -m pip install mlx-whisper      # Apple silicon; else faster-whisper
  ```

- One word is one caption. An article that cannot stand alone joins the next word («الـ CV»).
- Small speech models are refused: their word times are not good enough.

## Correct a word

The report prints the whole text to read, and the path of a file with every word:
`.capcutctl/captions.json` in the folder of your project. In that file, change the `text` of the word
under `cues`. Then:

```sh
capcutctl captions --replace --cues ".../My Edit/.capcutctl/captions.json" --project "My Edit"
```

- Each word stays at the time and the place that it has on the timeline now. So you can correct a word
  after `ripple`, after `--reposition`, and after an edit in CapCut.
- You can also change the `start`, the `end` and the `position` of a word, join two words, or divide
  one. A new word needs an `id` of its own. The times in the file are those of the last run. When the
  timeline changed since, first run the command once without a change: then the file has the times of now.
- A word that you changed in CapCut stays, and so does a word that you added to the caption track. Their
  size, colour and place from left to right do not: all words get the one style again. In an Arabic edit
  «50%» becomes «٥٠٪» again, and vowel marks go.
- A word that you split in CapCut or with `split` is one caption again, with one place.
- A text of three or more words on the caption track is no caption, and the command refuses it. The same
  for a text that is under 5 or over 85 percent from the bottom. Move such a text to a text track of its
  own: there it stays as it is.
- When a word was cut out of the video, delete it from `cues` too. Else the command refuses and names it.
  Do the same when you went back to an older version (`restore`, `stage discard`) and the command names a
  word. After that run the file has the words of the timeline, and you can correct them there.
- Do not change or delete `written`: with it the command finds each word on the timeline. Without it the
  times in the file count as they are, and they can be old. To make the file again from the timeline,
  set `"cues": []` and run the command.

The path is the same while you work on a staged copy (`capcutctl stage start`). `--replace` without
`--cues` writes all words again from the sound.

## Your own words

A cue file is a list, or `{ "version": 1, "language": "ar", "cues": [...] }`. Each cue has an `id`,
`start` and `end` in seconds of the **edited** timeline, `text` of one or two words, and maybe a
`position` in percent from the bottom (default 27). These times count as they are. This way needs no
speech model and no Python.

## Look and place

White Changa ExtraBold in size 28 with a thin black edge: a word is about 94 px tall in a real
1080x1920 export. The font is in the package. Arabic text gets Arabic digits, and a Latin word keeps
its own («GPT-5»).

The place follows the layout: under the chin on a full face, on the line of a split, away from a face
in a circle. `capcutctl gate` stops an edit with a word on the face, a word under the buttons of the
apps, or two styles.

## The typo pass

One small language model reads the text once and corrects typing errors. It uses the first of your own
signed-in command line tools in `CAPCUTCTL_CAPTION_TEXT_CHAIN` (default `claude-haiku,codex-luna`), so
**the text of the captions goes to that service**. With `off`, nothing leaves your computer.

A correction counts only when it changes 1 letter, or 2 letters that are at most 30% of the word. Else
a model also changes words that are right. When the pass fails, the text stays as it was heard, and the
report says so in `warnings`.

`CAPCUTCTL_CAPTION_TEXT_COMMAND` runs a command of your own instead: a JSON list of arguments, the
prompt on stdin, `{"fixes": []}` on stdout, at most 90 seconds, no shell.

## What you check yourself

CapCut draws this text, so `preview` does not show it. `capcutctl qa --project "My Edit" --times 3,9
--captions` draws the words at their place and size, so you see what they cover; CapCut's own look can
differ. Export, then let `capcutctl xray scan VIDEO --project "My Edit"` read the words in the real
picture, and watch the video once.

## For contributors

`tools/caption_engine` is a small copy of another caption engine, with its license. `provenance.json`
has the hash of every file. After a change in there, write the new hash and run the caption tests.
