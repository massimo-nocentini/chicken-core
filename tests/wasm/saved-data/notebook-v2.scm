;; -*- mode: scheme -*-
;; CHICKEN notebook: Fixture notebook

;; %%
(import notebook (chicken io) (chicken string))

;; %% [markdown]
;; # Fixture
;;
;; Some *markdown* with `code` and a [link](https://example.org).

;; %%


;; %%
(define (fact n)
  (if (= n 0) 1 (* n (fact (- n 1)))))

(fact 30)

;; %%
(print "out line")
(display "err line\n" (current-error-port))
(values 1 "two" #\c)

;; %%
(values)

;; %%
(table '((1 "one") (2 "two")) '("n" "name"))

;; %%
(svg '(svg (@ (viewBox "0 0 10 10") (width 10) (height 10)) (rect (@ (width 10) (height 10) (rx 2)))))

;; %%
(markdown "**bold** and _em_")

;; %%
(show (html '(p "first")) "slot")
(show (html '(p "second")) "slot")
'shown

;; %%
(define (f x) (car x))
(define (g x) (+ 1 (f x)))
(g 1)

;; %%
(define (range a b)
  (delay (if (< a b) (cons a (range (+ a 1) b)) '())))

(range 0 5)

;; %%
(define (stream-map f s)
  (delay (let ((p (force s)))
           (if (null? p) '() (cons (f (car p)) (stream-map f (cdr p)))))))

(stream-map (lambda (n) (range 0 n)) (range 1 4))

;; %%
(display "Your name? ")
(print "Hello, " (read-line) "!")

;; %%
(let loop () (loop))

;; %% [javascript]
;; 1 + 1

;; %% [javascript]
;; function boom() { throw new Error("boom"); }
;; function outer() { return boom(); }
;; outer()

;; %% [javascript]
;; setTimeout(() => { throw new Error("later"); }, 50);
;; "scheduled"

;; %% [javascript]
;; console.log("from js");
;; ({ a: 1, b: [2, 3] })

;; %% [markdown]
;; // a JavaScript cell made a text cell

;; %%
(display "never run")
