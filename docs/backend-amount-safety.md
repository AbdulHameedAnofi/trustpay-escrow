# Backend amount safety

Stellar token amounts use seven-decimal stroop precision. Controllers and
analytics must keep amounts as integer stroops (or decimal strings) through
validation, persistence, and response serialization. Avoid `Number`/`float8`
round-trips and two-decimal rounding for settlement values; display rounding
belongs only at the UI boundary.
