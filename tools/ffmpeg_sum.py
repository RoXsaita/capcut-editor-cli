"""A long sum inside an ffmpeg expression.

ffmpeg 8.1 refuses an expression that is more than 100 levels deep ("Cannot allocate memory"), and a plain
a+b+c+… gets one level deeper with every term. On 29 Dec 2026 that stopped the X-ray of every film of normal
length. Added in halves, 3,000 terms make 12 levels.
"""


def plus(terms):
    """These terms as one sum, in their order. A term with a sign must be a number first: -0.5*x, not -x."""
    terms = list(terms)
    if len(terms) < 2:
        return "".join(terms)
    half = len(terms) // 2
    return f"({plus(terms[:half])}+{plus(terms[half:])})"
